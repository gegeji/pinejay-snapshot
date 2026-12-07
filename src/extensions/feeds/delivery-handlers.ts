import type Database from 'better-sqlite3';
import { createReadingDocument } from './reading-store.js';
import { readFullFeedSource } from './briefing-lookup.js';

import { PermanentDeliveryError } from '../../core/delivery/delivery-errors.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { isValidIsoDate } from './date.js';
import {
  type DigestItem,
  type DigestItemMeta,
  type TelegramDigestRichBlock,
  renderDigestBody,
  renderDigestRichBlocks,
} from './digest-render.js';
import { insertBriefing, insertScore, markItemsBriefed, selectBriefingItemMeta, type ScoreInput } from './queries.js';

export interface BriefingItemTitle {
  id: number;
  label: string | null;
}

export interface WriteFeedScoreInput {
  actual_topic?: string;
  event_key?: string | null;
  new_fact?: string | null;
  evidence_complete?: boolean | null;
  item_id: number;
  score: number;
  in_pool: boolean;
  recommendation?: string | null;
  reason?: string | null;
  model_used: string;
  tier: 1 | 2;
}

export interface EmitDailyBriefingInput {
  briefing_date: string;
  telegraph_title: string | null;
  items: DigestItem[];
  exploration_count: number;
}

export interface EmitDailyBriefingDeps {
  sendMessage: (
    text: string,
    items: BriefingItemTitle[],
    briefingId: number,
    telegramRichBlocks: TelegramDigestRichBlock[],
  ) => Promise<void>;

  publishTelegraph: (input: {
    title: string;
    items: DigestItem[];
    meta: Map<number, DigestItemMeta>;
  }) => Promise<string | null>;

  feedbackButtonLimit: number;
}

const FEED_SCORE_WRITE_ATTEMPT_BUSY_TIMEOUT_MS = 200;
const FEED_SCORE_WRITE_RETRY_BACKOFF_MS = [50, 150, 400];

function isTransientSqliteWriteError(err: unknown): err is { code: string; message?: string } {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_READONLY'));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function currentBusyTimeoutMs(db: Database.Database): number {
  const row = db.pragma('busy_timeout') as Array<{ timeout: number }>;
  return row[0]?.timeout ?? 0;
}

async function insertScoreWithRetry(db: Database.Database, payload: ScoreInput): Promise<void> {
  const restoreBusyTimeoutMs = currentBusyTimeoutMs(db);
  let attempts = 0;
  let lastErr: unknown;
  try {
    for (;;) {
      attempts++;
      try {
        db.pragma(`busy_timeout = ${FEED_SCORE_WRITE_ATTEMPT_BUSY_TIMEOUT_MS}`);
        insertScore(db, payload);
        return;
      } catch (err) {
        lastErr = err;
        const backoffMs = FEED_SCORE_WRITE_RETRY_BACKOFF_MS[attempts - 1];
        if (!isTransientSqliteWriteError(err) || backoffMs === undefined) break;
        db.pragma(`busy_timeout = ${restoreBusyTimeoutMs}`);
        await sleep(backoffMs);
      }
    }
  } finally {
    db.pragma(`busy_timeout = ${restoreBusyTimeoutMs}`);
  }
  const errRecord = lastErr as { code?: string; message?: string } | undefined;
  recordRuntimeEvent({
    severity: 'error',
    summary: 'Feed score write failed after retries',
    detail: {
      kind: 'feed.score-write-failed',
      itemId: payload.item_id,
      attempts,
      error: errRecord?.message ?? String(lastErr),
      errorCode: errRecord?.code,
    },
  });
  throw lastErr;
}

export async function handleWriteFeedScore(db: Database.Database, input: unknown, operationId?: string): Promise<void> {
  const payload = parseWriteFeedScoreInput(input);
  if (operationId && scoreOperationExists(db, operationId)) {
    return;
  }
  if (!feedItemExists(db, payload.item_id)) {
    throw new PermanentDeliveryError('invalid feed score payload', {
      reason: 'invalid-feed-score-payload',
      throwSite: 'src/extensions/feeds/delivery-handlers.ts:handleWriteFeedScore:invalid-payload',
      errorClass: 'ValidationError',
    });
  }
  await insertScoreWithRetry(db, { ...payload, operation_id: operationId });
}

export async function handleEmitDailyBriefing(
  db: Database.Database,
  input: unknown,
  deps: EmitDailyBriefingDeps,
  operationId?: string,
): Promise<void> {
  const payload = parseEmitDailyBriefingInput(input);
  if (operationId && briefingOperationExists(db, operationId)) {
    return;
  }

  if (payload.items.length === 0) {
    insertBriefing(db, {
      briefing_date: payload.briefing_date,
      sent_at: new Date().toISOString(),
      content_md: '<silent>',
      item_count: 0,
      exploration_count: 0,
      silent: true,
      operation_id: operationId,
      reason: 'agent_emitted_empty',
    });
    return;
  }

  const itemIds = [...new Set(payload.items.flatMap((item) => item.source_item_ids ?? [item.item_id]))];

  if (!feedItemsBriefable(db, itemIds)) {
    throw new PermanentDeliveryError('invalid daily briefing payload', {
      reason: 'invalid-briefing-payload',
      throwSite: 'src/extensions/feeds/delivery-handlers.ts:handleEmitDailyBriefing:invalid-payload',
      errorClass: 'ValidationError',
    });
  }

  const existingForDate = findBriefingByDate(db, payload.briefing_date);
  if (existingForDate) {
    if (existingForDate.item_count !== 0) {
      throw new PermanentDeliveryError('daily briefing already exists for date', {
        reason: 'duplicate-briefing',
        throwSite: 'src/extensions/feeds/delivery-handlers.ts:handleEmitDailyBriefing:duplicate-briefing',
        errorClass: 'DuplicateError',
      });
    }
    deleteBriefingById(db, existingForDate.id);
  }

  const meta = selectBriefingItemMeta(db, itemIds);

  const telegraphTitle = payload.telegraph_title ?? defaultTelegraphTitle(payload.briefing_date);
  const telegraphUrl = await deps.publishTelegraph({ title: telegraphTitle, items: payload.items, meta });

  const contentMd = renderDigestBody(payload.items, {
    briefingDate: payload.briefing_date,
    telegraphUrl,
    feedbackButtonLimit: deps.feedbackButtonLimit,
  });
  const telegramRichBlocks = renderDigestRichBlocks(payload.items, {
    briefingDate: payload.briefing_date,
    telegraphUrl,
    feedbackButtonLimit: deps.feedbackButtonLimit,
  });

  const briefingId = insertBriefing(db, {
    briefing_date: payload.briefing_date,
    sent_at: new Date().toISOString(),
    content_md: contentMd,
    telegraph_url: telegraphUrl,
    item_count: payload.items.length,
    exploration_count: payload.exploration_count,
    silent: false,
    operation_id: operationId,
    reason: null,
  });

  const briefingItems: BriefingItemTitle[] = payload.items.map((item) => ({
    id: item.item_id,
    label: item.headline,
  }));

  db.transaction(() => {
    const insert = db.prepare('INSERT INTO feed_briefing_items VALUES (?, ?, ?, ?)');
    payload.items.forEach((item, index) =>
      insert.run(briefingId, index + 1, item.item_id, JSON.stringify({ ...item, source: meta.get(item.item_id) })),
    );
    createReadingDocument(db, {
      kind: 'feed',
      sourceKey: String(briefingId),
      logicalChannelId: 'feed',
      title: `今日情报 · ${payload.briefing_date}`,
      overview: contentMd,
      overviewFirst: true,
      items: payload.items.map((item) => ({
        id: String(item.item_id),
        title: item.headline,
        metadata: {
          topic: item.actual_topic ?? 'unknown',
          source: String(meta.get(item.item_id)?.source_id ?? ''),
          sourceLabel: meta.get(item.item_id)?.display_name ?? '',
          sources: JSON.stringify(
            (item.source_item_ids ?? [item.item_id]).map((id) => ({
              id: String(meta.get(id)?.source_id ?? ''),
              label: meta.get(id)?.display_name ?? '',
            })),
          ),
        },
        body: [
          item.paragraph,
          `来源：${meta.get(item.item_id)?.display_name ?? ''}`,
          meta.get(item.item_id)?.url ?? '',
        ].join('\n\n'),
        sourceIds: item.source_item_ids ?? [item.item_id],
        original: (item.source_item_ids ?? [item.item_id])
          .map((sourceId) =>
            [
              meta.get(sourceId)?.display_name ?? '',
              meta.get(sourceId)?.url ?? '',
              readFullFeedSource(db, sourceId).text,
            ].join('\n'),
          )
          .join('\n\n────────\n\n'),
      })),
    });
  })();

  try {
    await deps.sendMessage(contentMd, briefingItems, briefingId, telegramRichBlocks);
  } catch (err) {
    deleteBriefingById(db, briefingId);
    throw err;
  }

  markItemsBriefed(db, itemIds, briefingId);
}

function defaultTelegraphTitle(briefingDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(briefingDate);
  if (!m) return `今日情报 · ${briefingDate}`;
  return `今日情报 · ${Number(m[2])} 月 ${Number(m[3])} 日`;
}

function parseWriteFeedScoreInput(input: unknown): WriteFeedScoreInput {
  const value = asRecord(input);
  const itemId = value.item_id;
  const score = value.score;
  const inPool = value.in_pool;
  const tier = value.tier;
  const modelUsed = value.model_used;
  const recommendation = value.recommendation;
  const reason = value.reason;
  const actualTopic = value.actual_topic;
  const eventKey = value.event_key;
  const newFact = value.new_fact;
  const evidenceComplete = value.evidence_complete;

  if (
    !isPositiveInteger(itemId) ||
    typeof score !== 'number' ||
    !Number.isFinite(score) ||
    score < 0 ||
    score > 10 ||
    typeof inPool !== 'boolean' ||
    (tier !== 1 && tier !== 2) ||
    typeof modelUsed !== 'string' ||
    modelUsed.trim() === '' ||
    !isOptionalString(recommendation) ||
    !isOptionalString(reason) ||
    !isOptionalString(actualTopic) ||
    !isOptionalString(eventKey) ||
    !isOptionalString(newFact) ||
    (evidenceComplete !== undefined && evidenceComplete !== null && typeof evidenceComplete !== 'boolean')
  ) {
    throw new Error('invalid feed score payload');
  }

  return {
    item_id: itemId,
    actual_topic: typeof actualTopic === 'string' ? actualTopic : 'unknown',
    event_key: eventKey as string | null | undefined,
    new_fact: newFact as string | null | undefined,
    evidence_complete: evidenceComplete as boolean | null | undefined,
    score,
    in_pool: inPool,
    recommendation: recommendation ?? null,
    reason: reason ?? null,
    model_used: modelUsed,
    tier,
  };
}

function parseEmitDailyBriefingInput(input: unknown): EmitDailyBriefingInput {
  const value = asRecord(input);
  const briefingDate = value.briefing_date;
  const items = value.items;
  const explorationCount = value.exploration_count;
  const telegraphTitle = value.telegraph_title;

  const itemsOk = Array.isArray(items) && items.every(isValidDigestItem) && !hasDuplicateItemIds(items as DigestItem[]);

  if (
    typeof briefingDate !== 'string' ||
    !isValidIsoDate(briefingDate) ||
    !itemsOk ||
    typeof explorationCount !== 'number' ||
    !Number.isInteger(explorationCount) ||
    explorationCount < 0 ||
    !(telegraphTitle === undefined || telegraphTitle === null || typeof telegraphTitle === 'string')
  ) {
    throw new PermanentDeliveryError('invalid daily briefing payload', {
      reason: 'invalid-briefing-payload',
      throwSite: 'src/extensions/feeds/delivery-handlers.ts:parseEmitDailyBriefingInput',
      errorClass: 'ValidationError',
    });
  }

  const title = typeof telegraphTitle === 'string' && telegraphTitle.trim() !== '' ? telegraphTitle.trim() : null;
  return {
    briefing_date: briefingDate,
    telegraph_title: title,
    items: (items as DigestItem[]).map((item) => ({
      item_id: item.item_id,
      group: item.group,
      headline: item.headline,
      ...(typeof item.summary === 'string' && item.summary.trim() !== '' ? { summary: item.summary } : {}),
      paragraph: item.paragraph,
      source_item_ids: item.source_item_ids,
      actual_topic: item.actual_topic,
      event_key: item.event_key,
      new_fact: item.new_fact,
      ...(typeof item.keyword === 'string' && item.keyword.trim() !== '' ? { keyword: item.keyword.trim() } : {}),
    })),
    exploration_count: explorationCount,
  };
}

function isValidDigestItem(value: unknown): value is DigestItem {
  const item = asRecord(value);
  return (
    isPositiveInteger(item.item_id) &&
    typeof item.group === 'string' &&
    item.group.trim() !== '' &&
    typeof item.headline === 'string' &&
    item.headline.trim() !== '' &&
    (item.summary === undefined || typeof item.summary === 'string') &&
    typeof item.paragraph === 'string' &&
    (item.keyword === undefined || typeof item.keyword === 'string') &&
    (item.source_item_ids === undefined ||
      (Array.isArray(item.source_item_ids) &&
        item.source_item_ids.length > 0 &&
        item.source_item_ids.every(isPositiveInteger) &&
        item.source_item_ids.includes(item.item_id))) &&
    isOptionalString(item.actual_topic) &&
    isOptionalString(item.event_key) &&
    isOptionalString(item.new_fact)
  );
}

function hasDuplicateItemIds(items: DigestItem[]): boolean {
  const ids = items.map((item) => item.item_id);
  return new Set(ids).size !== ids.length;
}

function asRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {};
  }
  return input as Record<string, unknown>;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isOptionalString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === 'string';
}

function feedItemExists(db: Database.Database, itemId: number): boolean {
  return !!db.prepare('SELECT 1 FROM feed_items WHERE id = ? LIMIT 1').get(itemId);
}

function scoreOperationExists(db: Database.Database, operationId: string): boolean {
  return !!db.prepare('SELECT 1 FROM feed_scores WHERE operation_id = ? LIMIT 1').get(operationId);
}

function briefingOperationExists(db: Database.Database, operationId: string): boolean {
  return !!db.prepare('SELECT 1 FROM feed_briefings WHERE operation_id = ? LIMIT 1').get(operationId);
}

function findBriefingByDate(
  db: Database.Database,
  briefingDate: string,
): { id: number; silent: boolean; item_count: number } | null {
  const row = db
    .prepare('SELECT id, silent, item_count FROM feed_briefings WHERE briefing_date = ? LIMIT 1')
    .get(briefingDate) as { id: number; silent: number; item_count: number } | undefined;
  return row ? { id: row.id, silent: row.silent === 1, item_count: row.item_count } : null;
}

function deleteBriefingById(db: Database.Database, briefingId: number): void {
  db.prepare('DELETE FROM feed_briefings WHERE id = ?').run(briefingId);
}

function feedItemsBriefable(db: Database.Database, itemIds: number[]): boolean {
  if (itemIds.length === 0) return true;
  const uniqueIds = Array.from(new Set(itemIds));
  const placeholders = uniqueIds.map(() => '?').join(',');
  const row = db
    .prepare(
      `
        WITH current_tier_one_scores AS (
          SELECT
            feed_scores.*,
            row_number() OVER (
              PARTITION BY feed_scores.item_id
              ORDER BY feed_scores.scored_at DESC, feed_scores.id DESC
            ) AS rn
          FROM feed_scores
          WHERE feed_scores.tier = 1
            AND feed_scores.item_id IN (${placeholders})
        )
        SELECT count(*) AS count
        FROM feed_items
        JOIN current_tier_one_scores ON current_tier_one_scores.item_id = feed_items.id
        WHERE current_tier_one_scores.rn = 1
          AND feed_items.status = 'scored'
          AND current_tier_one_scores.in_pool = 1
          AND EXISTS (SELECT 1 FROM feed_sources WHERE feed_sources.id=feed_items.source_id AND enabled=1)
          AND current_tier_one_scores.briefing_id IS NULL
      `,
    )
    .get(...uniqueIds) as {
    count: number;
  };
  return row.count === uniqueIds.length;
}

export type SilentBriefingReason = 'no_new_value' | 'fetcher_degraded' | 'below_threshold';

export interface RecordSilentBriefingInput {
  briefing_date: string;
  reason: SilentBriefingReason;
}

export async function handleRecordSilentBriefing(
  db: Database.Database,
  input: unknown,
  operationId?: string,
): Promise<void> {
  const payload = parseRecordSilentBriefingInput(input);

  if (operationId && briefingOperationExists(db, operationId)) {
    return;
  }

  const existing = findBriefingByDate(db, payload.briefing_date);
  if (existing) {
    return;
  }

  insertBriefing(db, {
    briefing_date: payload.briefing_date,
    sent_at: new Date().toISOString(),
    content_md: '<silent>',
    item_count: 0,
    exploration_count: 0,
    silent: true,
    operation_id: operationId,
    reason: payload.reason,
  });
}

function parseRecordSilentBriefingInput(input: unknown): RecordSilentBriefingInput {
  if (typeof input !== 'object' || input === null) {
    throw new Error('invalid record_silent_briefing payload');
  }
  const v = input as Record<string, unknown>;
  if (typeof v.briefing_date !== 'string' || !isValidIsoDate(v.briefing_date)) {
    throw new Error('invalid record_silent_briefing payload: briefing_date');
  }
  if (v.reason !== 'no_new_value' && v.reason !== 'fetcher_degraded' && v.reason !== 'below_threshold') {
    throw new Error('invalid record_silent_briefing payload: reason');
  }
  return { briefing_date: v.briefing_date, reason: v.reason };
}
