import type { CallToolResult } from '@modelcontextprotocol/server';

import { writeMessageOut } from '../../core/db/messages-out.js';
import { clampInt } from '../../core/util/clamp.js';
import { newId } from '@shared/ids.js';
import { checkEmailDigest, getJson, getEmailJson, type EmailDigestCheckResult } from './host-fetch.js';
import { registerModuleTools } from './server.js';
import { z } from 'zod';

import { defineTool, err, ok } from './types.js';

function isPositiveInteger(value: number): boolean {
  return Number.isInteger(value) && value >= 1;
}

function isNonNegativeInteger(value: number): boolean {
  return Number.isInteger(value) && value >= 0;
}

function readArrayField(data: unknown, field: 'items' | 'briefings'): unknown[] {
  if (typeof data !== 'object' || data === null || !Array.isArray((data as Record<string, unknown>)[field])) {
    throw new Error(`host feed endpoint response missing ${field} array`);
  }
  return (data as Record<string, unknown>)[field] as unknown[];
}

const EMAIL_BODY_MAX_CHARS = 30_000;
const EMAIL_BODY_TRUNCATION_MARKER =
  '\n[host body truncated for digest; use the host-parsed paper titles / 匹配关键词 in the task prompt for full enumeration]';

function capEmailItemBody(item: unknown): unknown {
  if (typeof item !== 'object' || item === null) return item;
  const record = item as Record<string, unknown>;
  const body = record.body;
  if (typeof body !== 'string' || body.length <= EMAIL_BODY_MAX_CHARS) return item;
  return {
    ...record,
    body: `${body.slice(0, EMAIL_BODY_MAX_CHARS)}${EMAIL_BODY_TRUNCATION_MARKER}`,
    body_truncated: true,
    body_original_length: body.length,
  };
}

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

async function runRead(operation: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await operation();
  } catch (error) {
    return err(error instanceof Error ? error.message : String(error));
  }
}

function emitFeedSystemAction(action: string, payload: object, itemIdentity: string): CallToolResult | null {
  try {
    writeMessageOut({
      id: newId('feed'),
      kind: 'system',
      content: JSON.stringify({ action, ...payload }),
    });
    return null;
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    return err(
      `${action} did NOT record ${itemIdentity}: ${raw}. ` +
        'The data was not saved. Retry this call once; if it fails again, ' +
        'continue with the remaining items and report the failed ones in your summary.',
    );
  }
}

async function rejectNonCandidateItems(date: string, ids: number[]): Promise<CallToolResult | null> {
  if (ids.length === 0) return null;
  let candidates: Array<{ item_id: unknown; title: unknown }>;
  try {
    const data = await getJson('/emitable-briefing-items', { date });
    candidates = readArrayField(data, 'items') as Array<{ item_id: unknown; title: unknown }>;
  } catch {
    return null;
  }
  const candidateIds = new Set(candidates.map((candidate) => candidate.item_id));
  const unknown = ids.filter((id) => !candidateIds.has(id));
  if (unknown.length === 0) return null;
  const listing = candidates
    .map(
      (candidate) =>
        `${String(candidate.item_id)} ${typeof candidate.title === 'string' ? candidate.title.slice(0, 40) : ''}`,
    )
    .join('\n');
  return err(
    `emit_daily_briefing was NOT sent: item_id ${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not among the candidates read_emitable_briefing_items returns for ${date}. ` +
      'Match each headline to its item_id in the list below, fix the ids, and call emit_daily_briefing again with the full items array.\n' +
      `Candidates (item_id title):\n${listing}`,
  );
}

const readFeedPendingInput = z.object({
  limit: z.number().describe('Maximum items to read; clamped to 1..200.'),
});

const readScoreHistoryInput = z.object({
  top_n: z.number().describe('Maximum rows to read; clamped to 1..50.'),
});

const readCurationRulesInput = z.object({});

const readFeedPoolTodayInput = z.object({
  date: z.string().describe('Calendar date in YYYY-MM-DD format.'),
});

const readRecentBriefingsInput = z.object({
  days: z.number().describe('Lookback window in days; clamped to 1..30.'),
});

const searchFeedBriefingsInput = z.object({
  query: z.string().describe('One phrase from the reader, e.g. a name or term.'),
  days: z.number().optional().describe('Lookback window in days; default 30, clamped to 1..90.'),
});

const readFeedItemInput = z.object({
  item_id: z.number().describe('feed item id from search_feed_briefings.'),
  supplement: z
    .boolean()
    .optional()
    .describe(
      'For short or explicitly incomplete candidates, fetch and cache the linked article once per source content version. Failures are returned explicitly; never infer missing facts.',
    ),
  offset: z.number().optional().describe('Character offset for the saved source. Follow next_offset until null.'),
});

const setFeedPreferenceInput = z.object({
  scope: z.enum(['topic', 'source']),
  object: z.string().describe('Explicit topic or uniquely configured source ID/name; never unknown.'),
  choice: z.enum(['more', 'less', 'stop', 'undo']),
});

const evaluateFeedItemInput = z.object({
  briefing_id: z.number(),
  ordinal: z.number(),
  reason: z.enum(['useful', 'repeated', 'inaccurate', 'uninterested', 'undo']),
});

const writeFeedScoreInput = z.object({
  item_id: z.number().describe('Feed item id to score.'),
  actual_topic: z
    .string()
    .optional()
    .describe(
      'Actual article topic: AI, life/public affairs, science/engineering, computing, culture/deep reading. Never infer it from source category.',
    ),
  event_key: z.string().optional().describe('Stable event identity shared across sources and dates.'),
  new_fact: z.string().optional().describe('Concrete newly reported fact, not paraphrase or commentary.'),
  evidence_complete: z.boolean().optional().describe('Whether readable source text supports this score and facts.'),
  score: z.number().describe('Numeric relevance score.'),
  in_pool: z.boolean().describe('Whether the item should enter the daily briefing pool.'),
  recommendation: z.string().optional().describe('Optional one-line recommendation.'),
  reason: z.string().optional().describe('Optional scoring rationale.'),
  model_used: z.string().describe('Model identifier used for the score.'),
  tier: z.number().describe('Scoring tier.'),
});

const briefingItem = z.object({
  item_id: z.number().describe('feed_items.id for this item.'),
  source_item_ids: z
    .array(z.number())
    .optional()
    .describe('All source fragment IDs merged into this one event, including item_id.'),
  actual_topic: z.string().optional().describe('Actual content topic, not source category.'),
  event_key: z.string().optional().describe('Stable event identity shared across sources.'),
  new_fact: z.string().optional().describe('Specific new fact that justifies revisiting a previously covered event.'),
  group: z.string().describe('Semantic theme heading, e.g. "模型 · 估值/资本" (NOT source_kind).'),
  headline: z
    .string()
    .describe(
      'One-line title shown in the channel. Self-contained — the channel body no longer carries a 原文 link (it lives on the Telegraph deep page), so do not rely on a link to identify the subject.',
    ),
  keyword: z
    .string()
    .optional()
    .describe(
      'Optional 2–8 char salient term (the entity/subject) the host BOLDS inside the body line so the reader scans by keyword. Must be a literal substring of headline. Omit if no single term stands out.',
    ),
  summary: z
    .string()
    .describe(
      'Substantive reading paragraph proportional to source evidence, without a fixed sentence count. Cover what happened, the key mechanism or evidence, and why it matters; do not repeat the headline or pad with generic judgments.',
    ),
  paragraph: z
    .string()
    .describe(
      'Deeper expansion proportional to source evidence, without a fixed sentence count. Add background, concrete evidence/examples, implications, and caveats beyond summary. If the source is thin, state the evidence limit rather than inventing detail.',
    ),
});

type BriefingItem = z.infer<typeof briefingItem>;

const emitDailyBriefingInput = z.object({
  briefing_date: z.string().describe('Calendar date in YYYY-MM-DD format.'),
  telegraph_title: z
    .string()
    .optional()
    .describe('Optional title for the Telegraph deep page; host defaults to "今日情报 · M 月 D 日".'),
  items: z.array(briefingItem).describe('Ordered briefing items; array position is the displayed number (1-based).'),
  exploration_count: z.number().describe('Number of exploration items considered.'),
});

const readEmitableBriefingItemsInput = z.object({
  date: z.string().describe('YYYY-MM-DD'),
});

const recordSilentBriefingInput = z.object({
  briefing_date: z.string().describe('YYYY-MM-DD'),
  reason: z
    .enum(['no_new_value', 'fetcher_degraded', 'below_threshold'])
    .describe('The silent_reason returned by read_emitable_briefing_items.'),
});

export const readEmailItemsInput = z.object({
  item_ids: z.array(z.number()).describe('Email item ids from the task payload.'),
  offset: z
    .number()
    .optional()
    .describe('Saved body character offset; follow next_offset per email for complete reading.'),
});

export const emitEmailDigestInput = z.object({
  logical_channel_id: z.string().describe('Logical channel id, normally email-digest.'),
  content_md: z.string().describe('Full email digest markdown.'),
  item_ids: z.array(z.number()).describe('Email item ids covered by the digest.'),
  summaries: z
    .array(
      z.object({
        email_id: z.number(),
        status: z.enum(['displayed', 'merged', 'ignored', 'pending']),
        category: z.enum(['action', 'information', 'research']).optional(),
        title: z.string().optional(),
        reason: z.string().optional(),
        summary: z.string().optional(),
        action: z.string().optional(),
        deadline: z.string().nullable().optional(),
        evidence: z
          .array(
            z.object({
              field: z.enum(['summary', 'reason', 'action', 'deadline']),
              quote: z.string(),
            }),
          )
          .optional()
          .describe('Exact saved-source quotes supporting summary, any action and any stated deadline.'),
        merged_into: z.number().optional(),
        papers: z
          .array(
            z.object({
              title: z.string(),
              authors: z.string().optional(),
              identifier: z.string().optional(),
              url: z.string().optional(),
              contribution: z.string(),
            }),
          )
          .optional(),
      }),
    )
    .optional()
    .describe(
      'One coverage record per email id. displayed requires category action/information/research, title, reason, summary, action, and source deadline or null. merged requires merged_into. ignored/pending require reason. Research records preserve papers with title, authors, identifier, url, contribution.',
    ),
});

export type ReadEmailItemsInput = z.infer<typeof readEmailItemsInput>;
export type EmitEmailDigestInput = z.infer<typeof emitEmailDigestInput>;

async function handleReadFeedPending({ limit }: z.infer<typeof readFeedPendingInput>): Promise<CallToolResult> {
  const clamped = clampInt(limit, 50, 1, 200);
  return runRead(async () => {
    const data = await getJson('/pending', { limit: clamped });
    return ok(JSON.stringify(readArrayField(data, 'items')));
  });
}

async function handleReadScoreHistory({ top_n }: z.infer<typeof readScoreHistoryInput>): Promise<CallToolResult> {
  const topN = clampInt(top_n, 10, 1, 50);
  return runRead(async () => {
    const data = await getJson('/score-history', { top_n: topN });
    return ok(JSON.stringify(readArrayField(data, 'items')));
  });
}

async function handleReadCurationRules(): Promise<CallToolResult> {
  return runRead(async () => {
    const data = await getJson('/curation-rules', {});
    if (
      typeof data !== 'object' ||
      data === null ||
      typeof (data as { manual?: unknown }).manual !== 'string' ||
      typeof (data as { auto?: unknown }).auto !== 'string'
    ) {
      throw new Error('host /curation-rules returned malformed response (expected manual/auto strings)');
    }
    const d = data as { manual: string; auto: string; preferences?: unknown };
    const text = [
      '## 手写规则 (user-edited; treat as authoritative)',
      d.manual || '(empty)',
      '',
      '## 反馈自动追加 (feed_intel-appended; can be amended via record_feedback derived_rule)',
      d.auto || '(empty)',
      '',
      '## 当前明确推荐偏好 (active only; changes and revocations take effect immediately)',
      JSON.stringify(d.preferences ?? []),
    ].join('\n');
    return ok(text);
  });
}

export async function handleReadEmailItems(input: ReadEmailItemsInput): Promise<CallToolResult> {
  if (input.item_ids.length === 0 || input.item_ids.length > 50 || !input.item_ids.every(isPositiveInteger)) {
    return err('item_ids is required and must be a non-empty array of positive integers');
  }
  const ids = Array.from(new Set(input.item_ids));
  return runRead(async () => {
    const data = await getEmailJson({ ids: ids.join(','), offset: clampInt(input.offset, 0, 0, 10000000) });
    const items = readArrayField(data, 'items').map((item) => capEmailItemBody(item));
    return ok(JSON.stringify(items));
  });
}

async function handleReadFeedPoolToday({ date }: z.infer<typeof readFeedPoolTodayInput>): Promise<CallToolResult> {
  if (!validDate(date)) return err('date must be YYYY-MM-DD');
  return runRead(async () => {
    const data = await getJson('/pool-today', { date });
    return ok(JSON.stringify(readArrayField(data, 'items')));
  });
}

async function handleReadRecentBriefings({ days }: z.infer<typeof readRecentBriefingsInput>): Promise<CallToolResult> {
  const lookback = clampInt(days, 7, 1, 30);
  return runRead(async () => {
    const data = await getJson('/recent-briefings', { days: lookback });
    return ok(JSON.stringify(readArrayField(data, 'briefings')));
  });
}

async function handleSearchFeedBriefings(input: z.infer<typeof searchFeedBriefingsInput>): Promise<CallToolResult> {
  if (!input.query.trim()) return err('query must be a non-empty string');
  const { query } = input;
  const days = clampInt(input.days, 30, 1, 90);
  return runRead(async () => ok(JSON.stringify(await getJson('/briefing-search', { q: query, days }))));
}

async function handleReadFeedItem(input: z.infer<typeof readFeedItemInput>): Promise<CallToolResult> {
  if (!isPositiveInteger(input.item_id)) return err('item_id must be a positive integer');
  const id = input.item_id;
  const offset = clampInt(input.offset, 0, 0, 10000000);
  return runRead(async () =>
    ok(
      JSON.stringify(await getJson('/item', { id, offset, supplement: input.supplement === true ? 'true' : 'false' })),
    ),
  );
}

function handleSetFeedPreference(input: z.infer<typeof setFeedPreferenceInput>): CallToolResult {
  const failure = emitFeedSystemAction('set_feed_preference', input, 'explicit reader feedback');
  return failure ?? ok('Reader feedback queued for Host application');
}

function handleEvaluateFeedItem(input: z.infer<typeof evaluateFeedItemInput>): CallToolResult {
  const failure = emitFeedSystemAction('evaluate_feed_item', input, 'explicit reader feedback');
  return failure ?? ok('Reader feedback queued for Host application');
}

async function handleReadEmitableBriefingItems({
  date,
}: z.infer<typeof readEmitableBriefingItemsInput>): Promise<CallToolResult> {
  if (!validDate(date)) return err('date must be YYYY-MM-DD');
  try {
    const data = await getJson('/emitable-briefing-items', { date });
    return ok(JSON.stringify(data));
  } catch (e) {
    return err(`read_emitable_briefing_items failed: ${(e as Error).message}`);
  }
}

function handleWriteFeedScore(input: z.infer<typeof writeFeedScoreInput>): CallToolResult {
  if (!isPositiveInteger(input.item_id)) return err('item_id is required and must be a positive integer');
  if (input.model_used.length === 0) return err('model_used is required and must be a string');
  if (input.tier !== 1 && input.tier !== 2) return err('tier is required and must be exactly 1 or 2');

  const scoreFailure = emitFeedSystemAction(
    'write_feed_score',
    {
      item_id: input.item_id,
      score: input.score,
      in_pool: input.in_pool,
      recommendation: input.recommendation ?? null,
      reason: input.reason ?? null,
      model_used: input.model_used,
      tier: input.tier,
      actual_topic: input.actual_topic ?? 'unknown',
      event_key: input.event_key ?? null,
      new_fact: input.new_fact ?? null,
      evidence_complete: input.evidence_complete ?? null,
    },
    `item ${input.item_id}`,
  );
  if (scoreFailure) return scoreFailure;
  return ok(`scored item ${input.item_id} (score=${input.score}, in_pool=${input.in_pool})`);
}

async function handleEmitDailyBriefing(input: z.infer<typeof emitDailyBriefingInput>): Promise<CallToolResult> {
  if (!validDate(input.briefing_date)) {
    return err('briefing_date is required and must be YYYY-MM-DD');
  }
  const items: BriefingItem[] = [];
  for (const item of input.items) {
    if (!isPositiveInteger(item.item_id)) return err('each item.item_id must be a positive integer');
    if (item.group.trim() === '') return err('each item.group must be a non-empty string');
    if (item.headline.trim() === '') return err('each item.headline must be a non-empty string');
    if (item.summary.trim() === '') return err('each item.summary must be a non-empty string');
    const next: BriefingItem = {
      item_id: item.item_id,
      group: item.group,
      headline: item.headline,
      summary: item.summary,
      paragraph: item.paragraph,
    };
    if (item.keyword !== undefined && item.keyword.trim() !== '') next.keyword = item.keyword.trim();
    if (item.source_item_ids !== undefined) {
      if (
        !item.source_item_ids.length ||
        !item.source_item_ids.every(isPositiveInteger) ||
        !item.source_item_ids.includes(item.item_id)
      )
        return err('source_item_ids must contain positive source IDs including item_id');
      next.source_item_ids = [...new Set(item.source_item_ids)];
    }
    for (const field of ['actual_topic', 'event_key', 'new_fact'] as const) {
      const value = item[field];
      if (value !== undefined) next[field] = value;
    }
    items.push(next);
  }
  const ids = items.map((i) => i.item_id);
  if (new Set(ids).size !== ids.length) return err('items must not contain duplicate item_id');
  if (!isNonNegativeInteger(input.exploration_count)) {
    return err('exploration_count is required and must be a non-negative integer');
  }
  const candidateFailure = await rejectNonCandidateItems(input.briefing_date, ids);
  if (candidateFailure) return candidateFailure;
  const briefingFailure = emitFeedSystemAction(
    'emit_daily_briefing',
    {
      briefing_date: input.briefing_date,
      telegraph_title: input.telegraph_title ?? null,
      items,
      exploration_count: input.exploration_count,
    },
    `briefing ${input.briefing_date}`,
  );
  if (briefingFailure) return briefingFailure;
  return ok(`briefing emitted (date=${input.briefing_date}, items=${items.length})`);
}

function handleRecordSilentBriefing({
  briefing_date,
  reason,
}: z.infer<typeof recordSilentBriefingInput>): CallToolResult {
  if (!validDate(briefing_date)) return err('briefing_date must be YYYY-MM-DD');
  const silentFailure = emitFeedSystemAction(
    'record_silent_briefing',
    { briefing_date, reason },
    `silent briefing ${briefing_date}`,
  );
  if (silentFailure) return silentFailure;
  return ok(`recorded silent briefing ${briefing_date} reason=${reason}`);
}

export async function handleEmitEmailDigest(input: EmitEmailDigestInput): Promise<CallToolResult> {
  if (input.logical_channel_id.length === 0) {
    return err('logical_channel_id is required and must be a string');
  }
  if (input.content_md.trim().length === 0) {
    return err('content_md is required and must be a non-empty string');
  }
  if (input.item_ids.length === 0 || !input.item_ids.every(isPositiveInteger)) {
    return err('item_ids is required and must be a non-empty array of positive integers');
  }
  if (new Set(input.item_ids).size !== input.item_ids.length) {
    return err('item_ids must not contain duplicates');
  }

  const digestPayload = {
    logical_channel_id: input.logical_channel_id,
    content_md: input.content_md,
    item_ids: input.item_ids,
    summaries: input.summaries,
  };
  let check: EmailDigestCheckResult | null = null;
  try {
    check = await checkEmailDigest(digestPayload);
  } catch (error) {
    console.error(`[feed] emit_email_digest pre-check unavailable: ${String(error)}`);
  }
  if (check && !check.ok && check.alreadyDisposed) {
    return ok(
      'Nothing was sent: every email in item_ids was already covered by an earlier digest or skipped. Do not retry these item_ids.',
    );
  }
  if (check && !check.ok) {
    return err(
      [
        `emit_email_digest was NOT accepted: ${check.error}.`,
        ...check.issues.map((issue) => `- ${issue}`),
        ...(check.issues.length
          ? [
              'Nothing was sent. Copy each quote verbatim from read_email_items (subject or body of that email, or of an email merged into it; links and line breaks may be omitted, wording may not be changed or translated).',
              'If you cannot support an email with verbatim quotes, mark it pending with a reason. Then call emit_email_digest again with the same item_ids.',
            ]
          : ['Nothing was sent. Fix the payload and call emit_email_digest again with the same item_ids.']),
      ].join('\n'),
    );
  }
  const digestFailure = emitFeedSystemAction(
    'emit_email_digest',
    digestPayload,
    `email digest for ${input.logical_channel_id}`,
  );
  if (digestFailure) return digestFailure;
  return ok(`email digest emitted (items=${input.item_ids.length})`);
}

export const readFeedPending = defineTool({
  name: 'read_feed_pending',
  description:
    'Read pending unscored feed items from the host feed endpoint. Returns a JSON array of feed item objects; each carries source_kind and source_category so items can be scored channel-relatively (dual-track curation).',
  input: readFeedPendingInput,
  handler: handleReadFeedPending,
});

export const readScoreHistory = defineTool({
  name: 'read_score_history',
  description:
    'Read recent high-scoring feed items as scoring context, round-robined across source categories (each channel contributes its best before any contributes its second). Returns a JSON array of score history rows with category.',
  input: readScoreHistoryInput,
  handler: handleReadScoreHistory,
});

export const readCurationRules = defineTool({
  name: 'read_curation_rules',
  description: 'Read the user-maintained natural-language curation rules used to classify feed and email items.',
  input: readCurationRulesInput,
  handler: handleReadCurationRules,
});

export const readFeedPoolToday = defineTool({
  name: 'read_feed_pool_today',
  description:
    'Audit-only (NOT in Tier 2 main path). Read in-pool feed items for a calendar date. Returns a JSON array of feed item objects.',
  input: readFeedPoolTodayInput,
  handler: handleReadFeedPoolToday,
});

export const readRecentBriefings = defineTool({
  name: 'read_recent_briefings',
  description:
    'Audit-only (NOT in Tier 2 main path). Read recent feed briefings for cross-day deduplication. Returns a JSON array of briefings.',
  input: readRecentBriefingsInput,
  handler: handleReadRecentBriefings,
});

export const searchFeedBriefings = defineTool({
  name: 'search_feed_briefings',
  description:
    'Find what a reader in the feed channel is asking about. Searches the numbered entries of recent daily briefings, and the source articles those briefings linked, for one phrase (case, width and spacing are ignored, so "杂质 k" finds "杂质K"). Returns matching entries with briefing date and number, and matching source items with item_id and an excerpt. Pass the reader\'s own words; try a shorter phrase if nothing matches.',
  input: searchFeedBriefingsInput,
  handler: handleSearchFeedBriefings,
});

export const readFeedItem = defineTool({
  name: 'read_feed_item',
  description:
    'Read one source article behind a briefing entry as plain text: title, url, source, publish time, the briefing dates it appeared in, and up to 12000 characters of body.',
  input: readFeedItemInput,
  handler: handleReadFeedItem,
});

export const setFeedPreference = defineTool({
  name: 'set_feed_preference',
  description:
    'Immediately apply or revoke an explicit reader preference. Keep article evaluations separate. Use only a clear object the reader requested; ask one question if ambiguous.',
  input: setFeedPreferenceInput,
  handler: async (input) => handleSetFeedPreference(input),
});

export const evaluateFeedItem = defineTool({
  name: 'evaluate_feed_item',
  description:
    'Record or undo an evaluation of one numbered reading item without changing permanent recommendation preferences. Use the stable briefing_id and displayed ordinal.',
  input: evaluateFeedItemInput,
  handler: async (input) => handleEvaluateFeedItem(input),
});

export const writeFeedScore = defineTool({
  name: 'write_feed_score',
  description: 'Write a Tier 1 or Tier 2 score for a feed item. Host records the score and updates feed item state.',
  input: writeFeedScoreInput,
  handler: async (input) => handleWriteFeedScore(input),
});

export const emitDailyBriefing = defineTool({
  name: 'emit_daily_briefing',
  description:
    'Emit the daily feed briefing as an ORDERED list of items. The host renders the channel body (numbered + grouped + a summary paragraph per item), a Telegraph deep page (a longer paragraph per item), and the numbered feedback keyboard from this one ordering — do not pre-render markdown. Order items so same-group items are contiguous; the array position is the displayed number. Do not compress summaries to fit one Telegram message; the host safely splits long bodies. Do not pass a silent field; an empty items array is recorded as a silent agent_emitted_empty row (call record_silent_briefing instead when read_emitable_briefing_items returned a silent_reason).',
  input: emitDailyBriefingInput,
  handler: handleEmitDailyBriefing,
});

export const readEmitableBriefingItems = defineTool({
  name: 'read_emitable_briefing_items',
  description:
    "Tier 2 main path. Returns today's in_pool items already filtered by host (dedup vs last 7 briefings, max post age, score floor) plus diagnostic counts and a silent_reason. If silent_reason is non-null, call record_silent_briefing instead of emit_daily_briefing.",
  input: readEmitableBriefingItemsInput,
  handler: handleReadEmitableBriefingItems,
});

export const recordSilentBriefing = defineTool({
  name: 'record_silent_briefing',
  description:
    "Record that today's daily assembly produced no emit-able items, so feed_briefings has a row for /status queries. Call this only when read_emitable_briefing_items returned a non-null silent_reason; pass that reason verbatim. Never call this and emit_daily_briefing in the same session.",
  input: recordSilentBriefingInput,
  handler: async (input) => handleRecordSilentBriefing(input),
});

export const feedTools = [
  readFeedPending,
  readScoreHistory,
  readCurationRules,
  readFeedPoolToday,
  readRecentBriefings,
  searchFeedBriefings,
  readFeedItem,
  setFeedPreference,
  evaluateFeedItem,
  readEmitableBriefingItems,
  writeFeedScore,
  emitDailyBriefing,
  recordSilentBriefing,
];

registerModuleTools('feed', 'feeds', feedTools);
