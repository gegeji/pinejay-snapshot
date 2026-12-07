import type Database from 'better-sqlite3';
import { PENDING_ELIGIBLE_PREDICATE } from './pending-eligibility.js';
import { cleanFeedSource } from './source-cleaning.js';

import { DEAD_FAIL_THRESHOLD, defaultMinIntervalSecondsForKind } from './backoff.js';
import type { DigestItemMeta } from './digest-render.js';
import { readSection } from '../feedback/curation-rules-io.js';

export const DEFAULT_PENDING_MAX_POST_AGE_DAYS = 7;

export type FeedSourceRow = {
  kind: string;
  identifier: string;
};

export function readFeedSource(db: Database.Database, source_id: number): FeedSourceRow {
  const source = db.prepare('SELECT kind, identifier FROM feed_sources WHERE id = ?').get(source_id) as
    FeedSourceRow | undefined;

  if (!source) {
    throw new Error(`Feed source not found: ${source_id}`);
  }

  return source;
}

export type SelectPendingOptions = {
  now?: Date;
  maxPostAgeDays?: number;
};

export type FeedSourceInput = {
  kind: 'x_home' | 'x_user' | 'x_list' | 'rss' | 'podcast' | 'external_json';
  identifier: string;
  display_name?: string | null;
  category?: string | null;
  weight?: number;
  enabled?: boolean;
  added_at?: string;
};

export type FeedItemInput = {
  external_id: string;
  url?: string | null;
  author?: string | null;
  title?: string | null;
  body: string;
  posted_at?: string | null;
  fetched_at: string;
  is_retweet?: boolean | null;
  is_reply?: boolean | null;
  linked_urls?: string[] | null;
};

export type PendingItem = {
  id: number;
  source_id: number;
  external_id: string;
  url: string | null;
  author: string | null;
  title: string | null;
  body: string;
  posted_at: string | null;
  fetched_at: string;
  is_retweet: boolean | null;
  is_reply: boolean | null;
  linked_urls: string[] | null;
  source_kind: string;
  source_category: string | null;
  status: 'pending';
};

export type ScoreInput = {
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
  scored_at?: string;
  operation_id?: string | null;
};

export type InPoolItem = Omit<PendingItem, 'status'> & {
  status: 'scored';
  score_id: number;
  score: number;
  recommendation: string | null;
  reason: string | null;
  model_used: string;
  tier: 1 | 2;
  scored_at: string;
};

export type BriefingInput = {
  briefing_date: string;
  sent_at: string;
  channel_msg_ref?: string | null;
  content_md: string;
  telegraph_url?: string | null;
  item_count: number;
  exploration_count: number;
  silent?: boolean;
  operation_id?: string | null;
  reason?: 'no_new_value' | 'fetcher_degraded' | 'agent_emitted_empty' | 'below_threshold' | null;
};

export type RecentBriefing = {
  id: number;
  briefing_date: string;
  sent_at: string;
  channel_msg_ref: string | null;
  content_md: string;
  item_count: number;
  exploration_count: number;
  silent: boolean;
  item_ids: number[];
};

type FeedItemRow = Omit<PendingItem, 'is_retweet' | 'is_reply' | 'linked_urls'> & {
  is_retweet: number | null;
  is_reply: number | null;
  linked_urls: string | null;
};

type InPoolRow = Omit<InPoolItem, 'is_retweet' | 'is_reply' | 'linked_urls'> & {
  is_retweet: number | null;
  is_reply: number | null;
  linked_urls: string | null;
};

type RecentBriefingRow = Omit<RecentBriefing, 'silent' | 'item_ids'> & {
  silent: number;
  item_ids: string | null;
};

export function insertSource(db: Database.Database, input: FeedSourceInput): number {
  const addedAt = input.added_at ?? new Date().toISOString();
  const hasDisplayName = Object.hasOwn(input, 'display_name');
  const hasCategory = Object.hasOwn(input, 'category');
  const hasWeight = Object.hasOwn(input, 'weight');
  const hasEnabled = Object.hasOwn(input, 'enabled');
  const row = db
    .prepare(
      `
        INSERT INTO feed_sources (kind, identifier, display_name, category, weight, enabled, added_at, min_interval_seconds)
        VALUES (@kind, @identifier, @display_name, @category, @weight, @enabled, @added_at, @min_interval_seconds)
        ON CONFLICT(kind, identifier) DO UPDATE SET
          display_name = CASE WHEN @has_display_name = 1 THEN excluded.display_name ELSE feed_sources.display_name END,
          category = CASE WHEN @has_category = 1 THEN excluded.category ELSE feed_sources.category END,
          weight = CASE WHEN @has_weight = 1 THEN excluded.weight ELSE feed_sources.weight END,
          enabled = CASE WHEN @has_enabled = 1 THEN excluded.enabled ELSE feed_sources.enabled END
        RETURNING id
      `,
    )
    .get({
      kind: input.kind,
      identifier: input.identifier,
      display_name: input.display_name ?? null,
      category: input.category ?? null,
      weight: input.weight ?? 1,
      enabled: input.enabled === false ? 0 : 1,
      added_at: addedAt,
      min_interval_seconds: defaultMinIntervalSecondsForKind(input.kind),
      has_display_name: hasDisplayName ? 1 : 0,
      has_category: hasCategory ? 1 : 0,
      has_weight: hasWeight ? 1 : 0,
      has_enabled: hasEnabled ? 1 : 0,
    }) as { id: number };

  return row.id;
}

export function upsertItems(db: Database.Database, source_id: number, items: FeedItemInput[]): number {
  const insert = db.prepare(
    `
      INSERT OR IGNORE INTO feed_items (
        source_id,
        external_id,
        url,
        author,
        title,
        body,
        posted_at,
        fetched_at,
        is_retweet,
        is_reply,
        linked_urls,
        status
      )
      VALUES (
        @source_id,
        @external_id,
        @url,
        @author,
        @title,
        @body,
        @posted_at,
        @fetched_at,
        @is_retweet,
        @is_reply,
        @linked_urls,
        'pending'
      )
    `,
  );

  const run = db.transaction((batch: FeedItemInput[]) => {
    let inserted = 0;
    for (const item of batch) {
      const cleaned = cleanFeedSource(item.body, item.title ?? '');
      const result = insert.run(toItemParams(source_id, { ...item, body: cleaned.text }));
      inserted += result.changes;
      const existing = !result.changes
        ? (db
            .prepare(
              `SELECT i.id,i.status,i.body,d.version FROM feed_items i LEFT JOIN feed_source_documents d ON d.item_id=i.id WHERE i.source_id=? AND i.external_id=?`,
            )
            .get(source_id, item.external_id) as
            { id: number; status: string; body: string; version: string | null } | undefined)
        : undefined;
      if (
        !result.changes &&
        (!existing || !['pending', 'scored'].includes(existing.status) || existing.version !== null)
      )
        continue;
      const rootId = existing?.id ?? Number(result.lastInsertRowid);
      db.prepare('INSERT OR REPLACE INTO feed_source_documents VALUES (?, ?, ?, ?)').run(
        rootId,
        cleaned.version,
        item.body,
        JSON.stringify(cleaned.fragments),
      );
      db.prepare('UPDATE feed_items SET body=? WHERE id=?').run(capItemBody(cleaned.text), rootId);
      db.prepare('UPDATE feed_items SET body_version=? WHERE id=?').run(cleaned.version, rootId);
      if (existing?.status === 'scored' && existing.body !== capItemBody(cleaned.text))
        db.prepare("UPDATE feed_items SET status='pending' WHERE id=?").run(rootId);
      if (cleaned.fragments.length > 1) {
        db.prepare("UPDATE feed_items SET status='expired' WHERE id=?").run(rootId);
        for (const fragment of cleaned.fragments) {
          const child = insert.run(
            toItemParams(source_id, {
              ...item,
              external_id: `${item.external_id}#${fragment.part_key}`,
              title: fragment.title,
              body: fragment.text,
            }),
          );
          if (child.changes) {
            inserted += child.changes;
            db.prepare('UPDATE feed_items SET parent_item_id=?, part_key=?, body_version=? WHERE id=?').run(
              rootId,
              fragment.part_key,
              cleaned.version,
              Number(child.lastInsertRowid),
            );
          }
        }
      }
    }
    return inserted;
  });

  return run(items) as number;
}

function upgradeRecentFeedSources(db: Database.Database, now: Date, days: number): void {
  const cutoff = new Date(now.getTime() - days * 86400000).toISOString();
  const rows = db
    .prepare(
      `SELECT i.* FROM feed_items i JOIN feed_sources s ON s.id=i.source_id LEFT JOIN feed_source_documents d ON d.item_id=i.id WHERE i.status IN ('pending','scored') AND s.enabled=1 AND i.parent_item_id IS NULL AND d.item_id IS NULL AND (datetime(i.fetched_at)>=datetime(?) OR datetime(i.posted_at)>=datetime(?)) ORDER BY i.id LIMIT 1000`,
    )
    .all(cutoff, cutoff) as Array<FeedItemInput & { source_id: number }>;
  for (const row of rows)
    upsertItems(db, row.source_id, [
      { ...row, linked_urls: typeof row.linked_urls === 'string' ? JSON.parse(row.linked_urls) : row.linked_urls },
    ]);
}
export function selectPending(db: Database.Database, limit: number, opts: SelectPendingOptions = {}): PendingItem[] {
  const maxPostAgeDays = opts.maxPostAgeDays ?? DEFAULT_PENDING_MAX_POST_AGE_DAYS;
  const now = opts.now ?? new Date();
  upgradeRecentFeedSources(db, now, maxPostAgeDays);
  const cutoff = new Date(now.getTime() - maxPostAgeDays * 24 * 60 * 60 * 1000).toISOString();
  const rows = db
    .prepare(
      `
        SELECT
          feed_items.*,
          feed_sources.kind     AS source_kind,
          feed_sources.category AS source_category
        FROM feed_items
        JOIN feed_sources ON feed_sources.id = feed_items.source_id
        WHERE status = 'pending'
          AND feed_sources.enabled = 1
          AND (${PENDING_ELIGIBLE_PREDICATE})
        ORDER BY fetched_at ASC
        LIMIT @limit
      `,
    )
    .all({ cutoff, limit }) as FeedItemRow[];

  return rows.map((row) => normalizePendingItem(row));
}

export function insertScore(db: Database.Database, input: ScoreInput): number {
  const insert = db.prepare(
    `
      INSERT INTO feed_scores (
        item_id,
        score,
        in_pool,
        recommendation,
        reason,
        model_used,
        tier,
        scored_at,
        operation_id
      )
      VALUES (
        @item_id,
        @score,
        @in_pool,
        @recommendation,
        @reason,
        @model_used,
        @tier,
        @scored_at,
        @operation_id
      )
    `,
  );
  const markScored = db.prepare("UPDATE feed_items SET status = 'scored' WHERE id = ? AND status = 'pending'");
  const scoredAt = input.scored_at ?? new Date().toISOString();

  const run = db.transaction(() => {
    const result = insert.run({
      item_id: input.item_id,
      score: input.score,
      in_pool: input.in_pool ? 1 : 0,
      recommendation: input.recommendation ?? null,
      reason: input.reason ?? null,
      model_used: input.model_used,
      tier: input.tier,
      scored_at: scoredAt,
      operation_id: input.operation_id ?? null,
    });
    db.prepare('UPDATE feed_scores SET actual_topic=?, event_key=?, new_fact=?, evidence_complete=? WHERE id=?').run(
      input.actual_topic ?? 'unknown',
      input.event_key ?? null,
      input.new_fact ?? null,
      input.evidence_complete == null ? null : Number(input.evidence_complete),
      Number(result.lastInsertRowid),
    );
    markScored.run(input.item_id);
    return Number(result.lastInsertRowid);
  });

  return run() as number;
}

export function selectInPoolToday(db: Database.Database, date: string): InPoolItem[] {
  const rows = db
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
        )
        SELECT
          feed_items.*,
          current_tier_one_scores.id AS score_id,
          current_tier_one_scores.score,
          current_tier_one_scores.recommendation,
          current_tier_one_scores.reason,
          current_tier_one_scores.model_used,
          current_tier_one_scores.tier,
          current_tier_one_scores.scored_at
        FROM current_tier_one_scores
        JOIN feed_items ON feed_items.id = current_tier_one_scores.item_id
        JOIN feed_sources ON feed_sources.id = feed_items.source_id AND feed_sources.enabled = 1
        WHERE current_tier_one_scores.rn = 1
          AND current_tier_one_scores.in_pool = 1
          AND current_tier_one_scores.briefing_id IS NULL
          AND feed_items.status = 'scored'
          AND date(current_tier_one_scores.scored_at) = date(?)
        ORDER BY current_tier_one_scores.score DESC, current_tier_one_scores.scored_at ASC
      `,
    )
    .all(date) as InPoolRow[];

  return rows.map((row) => normalizeInPoolItem(row));
}

export function insertBriefing(db: Database.Database, input: BriefingInput): number {
  const result = db
    .prepare(
      `
        INSERT INTO feed_briefings (
          briefing_date,
          sent_at,
          channel_msg_ref,
          content_md,
          telegraph_url,
          item_count,
          exploration_count,
          silent,
          operation_id,
          reason
        )
        VALUES (
          @briefing_date,
          @sent_at,
          @channel_msg_ref,
          @content_md,
          @telegraph_url,
          @item_count,
          @exploration_count,
          @silent,
          @operation_id,
          @reason
        )
      `,
    )
    .run({
      briefing_date: input.briefing_date,
      sent_at: input.sent_at,
      channel_msg_ref: input.channel_msg_ref ?? null,
      content_md: input.content_md,
      telegraph_url: input.telegraph_url ?? null,
      item_count: input.item_count,
      exploration_count: input.exploration_count,
      silent: input.silent === true ? 1 : 0,
      operation_id: input.operation_id ?? null,
      reason: input.reason ?? null,
    });

  return Number(result.lastInsertRowid);
}

export function updateBriefingChannelMsgRef(db: Database.Database, briefingId: number, channelMsgRef: string): void {
  db.prepare('UPDATE feed_briefings SET channel_msg_ref = ? WHERE id = ?').run(channelMsgRef, briefingId);
}

export function selectBriefingItemMeta(db: Database.Database, item_ids: number[]): Map<number, DigestItemMeta> {
  const result = new Map<number, DigestItemMeta>();
  if (item_ids.length === 0) return result;
  const placeholders = item_ids.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT
         fi.id AS id,
         fi.source_id AS source_id,
         fi.url AS url,
         fi.title AS title,
         fi.posted_at AS posted_at,
         src.display_name AS display_name,
         src.identifier AS source_identifier,
         src.kind AS source_kind
       FROM feed_items fi
       LEFT JOIN feed_sources src ON src.id = fi.source_id
       WHERE fi.id IN (${placeholders})`,
    )
    .all(...item_ids) as Array<{
    id: number;
    url: string | null;
    title: string | null;
    posted_at: string | null;
    display_name: string | null;
    source_identifier: string | null;
    source_kind: string | null;
  }>;
  for (const row of rows) {
    result.set(row.id, {
      source_id: (row as typeof row & { source_id: number }).source_id,
      url: row.url,
      title: row.title,
      posted_at: row.posted_at,
      display_name: row.display_name,
      source_identifier: row.source_identifier,
      source_kind: row.source_kind,
    });
  }
  return result;
}

export function markItemsBriefed(db: Database.Database, item_ids: number[], briefing_id: number): void {
  if (item_ids.length === 0) {
    return;
  }

  const markItem = db.prepare("UPDATE feed_items SET status = 'briefed' WHERE id = ? AND status = 'scored'");
  const attachScore = db.prepare(
    `
      UPDATE feed_scores
      SET briefing_id = ?
      WHERE id = (
        SELECT id
        FROM (
          SELECT
            id,
            in_pool,
            briefing_id,
            row_number() OVER (ORDER BY scored_at DESC, id DESC) AS rn
          FROM feed_scores
          WHERE item_id = ?
            AND tier = 1
        )
        WHERE rn = 1
          AND in_pool = 1
          AND briefing_id IS NULL
      )
    `,
  );

  const run = db.transaction((ids: number[]) => {
    for (const itemId of ids) {
      markItem.run(itemId);
      attachScore.run(briefing_id, itemId);
    }
  });

  run(item_ids);
}

export function selectRecentBriefings(db: Database.Database, days: number): RecentBriefing[] {
  const rows = db
    .prepare(
      `
        SELECT
          feed_briefings.id,
          feed_briefings.briefing_date,
          feed_briefings.sent_at,
          feed_briefings.channel_msg_ref,
          feed_briefings.content_md,
          feed_briefings.item_count,
          feed_briefings.exploration_count,
          feed_briefings.silent,
          json_group_array(feed_scores.item_id) FILTER (WHERE feed_scores.item_id IS NOT NULL) AS item_ids
        FROM feed_briefings
        LEFT JOIN feed_scores ON feed_scores.briefing_id = feed_briefings.id
        WHERE date(feed_briefings.briefing_date) >= date('now', ?)
        GROUP BY feed_briefings.id
        ORDER BY feed_briefings.briefing_date DESC
      `,
    )
    .all(`-${days} days`) as RecentBriefingRow[];

  return rows.map((row) => ({
    ...row,
    silent: row.silent === 1,
    item_ids: parseItemIds(row.item_ids),
  }));
}

function parseItemIds(raw: string | null): number[] {
  return raw === null ? [] : Array.from(new Set(JSON.parse(raw) as number[]));
}

export function selectBriefingByMessageRef(
  db: Database.Database,
  channelMsgRef: string,
): { id: number; item_ids: number[] } | null {
  const row = db
    .prepare(
      `
        SELECT
          feed_briefings.id AS id,
          json_group_array(feed_scores.item_id)
            FILTER (WHERE feed_scores.item_id IS NOT NULL) AS item_ids
        FROM feed_briefings
        LEFT JOIN feed_scores ON feed_scores.briefing_id = feed_briefings.id
        WHERE feed_briefings.channel_msg_ref = ? OR EXISTS (
          SELECT 1 FROM feed_reading_messages m
          WHERE m.document_id=feed_briefings.reading_id AND ((CASE WHEN m.platform_id LIKE 'telegram:%' THEN substr(m.platform_id,10) ELSE m.platform_id END) || ':' || m.message_id)=?
        )
        GROUP BY feed_briefings.id
        LIMIT 1
      `,
    )
    .get(channelMsgRef, channelMsgRef) as { id: number; item_ids: string | null } | undefined;
  if (!row) return null;
  const item_ids = selectStableBriefingItemIds(db, row.id);
  return { id: row.id, item_ids };
}

export function selectStableBriefingItemIds(db: Database.Database, briefingId: number): number[] {
  return (
    db
      .prepare('SELECT item_id FROM feed_briefing_items WHERE briefing_id=? ORDER BY ordinal')
      .all(briefingId) as Array<{ item_id: number }>
  ).map((row) => row.item_id);
}

export const FEED_ITEM_BODY_MAX_CHARS = 60_000;

function capItemBody(body: string): string {
  return body.length <= FEED_ITEM_BODY_MAX_CHARS
    ? body
    : `${body.slice(0, FEED_ITEM_BODY_MAX_CHARS)}\n\n[truncated at ${FEED_ITEM_BODY_MAX_CHARS} chars]`;
}

function toItemParams(source_id: number, item: FeedItemInput) {
  return {
    source_id,
    external_id: item.external_id,
    url: item.url ?? null,
    author: item.author ?? null,
    title: item.title ?? null,
    body: capItemBody(item.body),
    posted_at: item.posted_at ?? null,
    fetched_at: item.fetched_at,
    is_retweet: item.is_retweet == null ? null : item.is_retweet ? 1 : 0,
    is_reply: item.is_reply == null ? null : item.is_reply ? 1 : 0,
    linked_urls: item.linked_urls == null ? null : JSON.stringify(item.linked_urls),
  };
}

function decodeItemFlags(row: { is_retweet: number | null; is_reply: number | null; linked_urls: string | null }): {
  is_retweet: boolean | null;
  is_reply: boolean | null;
  linked_urls: string[] | null;
} {
  return {
    is_retweet: row.is_retweet == null ? null : row.is_retweet === 1,
    is_reply: row.is_reply == null ? null : row.is_reply === 1,
    linked_urls: row.linked_urls == null ? null : (JSON.parse(row.linked_urls) as string[]),
  };
}

function normalizePendingItem(row: FeedItemRow): PendingItem {
  return {
    ...row,
    ...decodeItemFlags(row),
    status: 'pending',
  };
}

function normalizeInPoolItem(row: InPoolRow): InPoolItem {
  return {
    ...row,
    ...decodeItemFlags(row),
    status: 'scored',
  };
}

import type { FeedFilterConfig } from './filter-config.js';

export interface FeedFetcherHealth {
  dead_sources: string[];
  today_increment: number;
}

export type SilentReason = 'no_new_value' | 'fetcher_degraded' | 'below_threshold' | null;

export interface EmitableBriefingItem {
  actual_topic?: string;
  event_key?: string | null;
  new_fact?: string | null;
  evidence_complete?: boolean | null;
  parent_item_id?: number | null;
  part_key?: string | null;
  item_id: number;
  source_kind: string;
  source_identifier: string;
  category: string | null;
  score: number;
  recommendation: string | null;
  url: string | null;
  author: string | null;
  title: string | null;
  body: string;
  posted_at: string | null;
}

export interface EmitableBriefingResult {
  recent_events?: Array<{ event_key: string; new_fact: string | null; briefing_date: string }>;
  items: EmitableBriefingItem[];
  pool_size: number;
  excluded_by_dedup: number;
  excluded_by_age: number;
  excluded_by_score: number;
  fetcher_health: FeedFetcherHealth;
  silent_reason: SilentReason;
}

export function selectEmitableBriefingItems(
  db: Database.Database,
  date: string,
  config: FeedFilterConfig,
  health: FeedFetcherHealth,
): EmitableBriefingResult {
  upgradeRecentFeedSources(db, new Date(`${date}T23:59:59Z`), config.max_post_age_days);
  const lookbackDays = config.recent_briefings_lookback_days;
  const maxAgeDays = config.max_post_age_days;
  const scoreFloor = config.score_floor;
  const silentThreshold = config.silent_threshold;

  const drainWindowDays = Math.max(lookbackDays, maxAgeDays);

  const poolRows = db
    .prepare(
      `
        WITH latest_score AS (
          SELECT s.*, ROW_NUMBER() OVER (PARTITION BY s.item_id ORDER BY s.scored_at DESC, s.id DESC) AS rn
          FROM feed_scores s
        )
        SELECT
          i.id            AS item_id,
          src.kind        AS source_kind,
          src.identifier  AS source_identifier,
          src.category    AS category,
          ls.score        AS score,
          ls.recommendation AS recommendation,
          ls.briefing_id  AS briefing_id,
          ls.actual_topic, ls.event_key, ls.new_fact, ls.evidence_complete,
          i.parent_item_id, i.part_key,
          i.url, i.author, i.title, i.body, i.posted_at
        FROM feed_items i
        JOIN latest_score ls ON ls.item_id = i.id AND ls.rn = 1
        JOIN feed_sources src ON src.id = i.source_id
        WHERE ls.in_pool = 1
          AND src.enabled = 1
          AND i.status = 'scored'
          AND NOT EXISTS (SELECT 1 FROM feed_preferences p WHERE p.revoked_at IS NULL AND p.choice='stop' AND ((p.scope='source' AND p.object=CAST(i.source_id AS TEXT)) OR (p.scope='topic' AND p.object=ls.actual_topic)))
          AND date(ls.scored_at) BETWEEN date(?, ?) AND date(?)
      `,
    )
    .all(date, `-${drainWindowDays} days`, date) as Array<{
    item_id: number;
    source_kind: string;
    source_identifier: string;
    category: string | null;
    score: number;
    recommendation: string | null;
    briefing_id: number | null;
    url: string | null;
    author: string | null;
    title: string | null;
    body: string;
    posted_at: string | null;
    actual_topic: string;
    event_key: string | null;
    new_fact: string | null;
    evidence_complete: number | null;
    parent_item_id: number | null;
    part_key: string | null;
  }>;

  const recentBriefingIds = db
    .prepare(`SELECT id FROM feed_briefings WHERE date(briefing_date) >= date(?, ?) AND silent = 0`)
    .all(date, `-${lookbackDays} days`) as Array<{ id: number }>;
  const recentBriefingIdSet = new Set(recentBriefingIds.map((r) => r.id));

  const ageCutoffMs = new Date(date).getTime() - maxAgeDays * 86_400_000;

  let excluded_by_dedup = 0;
  let excluded_by_age = 0;
  let excluded_by_score = 0;
  const items: EmitableBriefingItem[] = [];

  for (const row of poolRows) {
    if (row.briefing_id !== null && recentBriefingIdSet.has(row.briefing_id)) {
      excluded_by_dedup++;
      continue;
    }
    if (row.posted_at && new Date(row.posted_at).getTime() < ageCutoffMs) {
      excluded_by_age++;
      continue;
    }
    if (row.score < scoreFloor) {
      excluded_by_score++;
      continue;
    }
    items.push({
      actual_topic: row.actual_topic,
      event_key: row.event_key,
      new_fact: row.new_fact,
      evidence_complete: row.evidence_complete === null ? null : Boolean(row.evidence_complete),
      parent_item_id: row.parent_item_id,
      part_key: row.part_key,
      item_id: row.item_id,
      source_kind: row.source_kind,
      source_identifier: row.source_identifier,
      category: row.category,
      score: row.score,
      recommendation: row.recommendation,
      url: row.url,
      author: row.author,
      title: row.title,
      body: row.body,
      posted_at: row.posted_at,
    });
  }

  let silent_reason: SilentReason = null;
  const hasDeadSource = health.dead_sources.length > 0;
  const fetcher_faulted = hasDeadSource;
  if (items.length === 0) {
    silent_reason = fetcher_faulted ? 'fetcher_degraded' : 'no_new_value';
  } else if (items.length < silentThreshold) {
    silent_reason = 'below_threshold';
  }

  return {
    items,
    recent_events: db
      .prepare(
        `SELECT DISTINCT s.event_key, s.new_fact, b.briefing_date FROM feed_scores s JOIN feed_briefings b ON b.id=s.briefing_id WHERE s.event_key IS NOT NULL AND date(b.briefing_date)>=date(?,?) ORDER BY b.briefing_date DESC`,
      )
      .all(date, `-${lookbackDays} days`) as Array<{
      event_key: string;
      new_fact: string | null;
      briefing_date: string;
    }>,
    pool_size: poolRows.length,
    excluded_by_dedup,
    excluded_by_age,
    excluded_by_score,
    fetcher_health: health,
    silent_reason,
  };
}

export function computeFeedFetcherHealth(db: Database.Database, date: string): FeedFetcherHealth {
  const dead = db
    .prepare(
      `SELECT src.kind, src.identifier
       FROM feed_state st
       JOIN feed_sources src ON src.id = st.source_id
       WHERE st.last_fetch_status = 'dead'
         AND src.enabled = 1
         AND COALESCE(st.consecutive_fails, 0) <= @freshlyDeadCutoff`,
    )
    .all({ freshlyDeadCutoff: DEAD_FAIL_THRESHOLD * 2 }) as Array<{ kind: string; identifier: string }>;
  const incr = db.prepare(`SELECT COUNT(*) AS n FROM feed_items WHERE date(fetched_at) = date(?)`).get(date) as {
    n: number;
  };
  return {
    dead_sources: dead.map((d) => `${d.kind}:${d.identifier}`),
    today_increment: incr.n,
  };
}

export type FeedbackSource = 'alpha' | 'gamma' | 'delta';
export type FeedbackKind = 'negative' | 'positive' | 'elaborate' | 'free_text' | 'ambiguous';

export type FeedbackRow = {
  id: number;
  source: FeedbackSource;
  kind: FeedbackKind;
  item_ids: string | null;
  raw_text: string | null;
  derived_rule_id: string | null;
  channel: string;
  user_id: string;
  original_message_id: string | null;
  digest_briefing_id: number | null;
  ts: string;
  undone_at: string | null;
  undone_reason: string | null;
};

export function selectRecentFeedback(
  feedDb: Database.Database,
  args: { days: number; source?: FeedbackSource },
): FeedbackRow[] {
  const cutoff = new Date(Date.now() - args.days * 86400_000).toISOString();
  const where = ['ts > @cutoff', 'undone_at IS NULL'];
  const params: Record<string, unknown> = { cutoff };
  if (args.source) {
    where.push('source = @source');
    params.source = args.source;
  }
  return feedDb
    .prepare(`SELECT * FROM feedback WHERE ${where.join(' AND ')} ORDER BY ts DESC`)
    .all(params) as FeedbackRow[];
}

export async function selectCurationRulesSectioned(
  curationRulesPath: string,
): Promise<{ manual: string; auto: string }> {
  return {
    manual: (await readSection(curationRulesPath, '手写规则')).trim(),
    auto: (await readSection(curationRulesPath, '反馈自动追加')).trim(),
  };
}
