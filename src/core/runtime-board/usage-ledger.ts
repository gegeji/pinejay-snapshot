import { productFailure, type ProductFailure, type EmptyProductErrorCode } from '../../shared/i18n/product-errors.js';
import { getDb } from '../../shared/db/connection.js';
import { USAGE_ACCOUNTING_CUTOVER_AT } from '../../shared/config.js';
import { InvalidQueryError } from './http-errors.js';
import type { RuntimeBoardUsage, UsageRollup } from './types-v2.js';
import type * as Wire from '../../shared/contracts/shared/session-detail-wire.js';
import type { UsageBreakdownRow } from '../../shared/contracts/shared/session-detail-wire.js';

const GRANULARITIES = ['day', 'month'] as const;
const GROUP_BYS = ['agent_group', 'provider', 'model', 'kind'] as const;

export type UsageGranularity = (typeof GRANULARITIES)[number];
export type UsageGroupBy = (typeof GROUP_BYS)[number];

export interface UsageSeriesQuery {
  granularity: UsageGranularity;
  from: string;
  to: string;
  groupBy: UsageGroupBy;
  agentGroupId?: string;
}

export interface UsageSeriesRow {
  bucket: string;
  key: string;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheReadKnownTurns: number;
  cacheWriteKnownTurns: number;
  costUsd: number;
  costKnownTurns: number;
  estimatedCostUsd: number;
  unpricedTurns: number;
  turns: number;
}

export interface UsageSummary {
  today: UsageLensRollup;
  last7d: UsageLensRollup;
  thisMonth: UsageLensRollup;
  allTime: UsageLensRollup;
  usageAccountingCutoverAt: string;
  hasPreCutoverTurns: boolean;
}

export interface UsageLensRollup extends UsageRollup {
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheReadKnownTurns: number;
  cacheWriteKnownTurns: number;
  costKnownTurns: number;
  unpricedTurns: number;
  hasPreCutoverTurns: boolean;
}

export type { LedgerSessionUsageTurn } from '../../shared/contracts/shared/session-detail-wire.js';
export type LedgerSessionUsageResult = Wire.LedgerSessionUsageResult<ProductFailure>;
type LedgerSessionUsageTurn = Wire.LedgerSessionUsageTurn;

export class UsageSeriesQueryError extends InvalidQueryError {
  readonly failure;
  constructor(legacy: string, code: EmptyProductErrorCode) {
    super(legacy);
    this.failure = productFailure(code, {});
  }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseUsageSeriesQuery(sp: URLSearchParams): UsageSeriesQuery {
  const granularity = sp.get('granularity') ?? 'day';
  if (!(GRANULARITIES as readonly string[]).includes(granularity)) {
    throw new UsageSeriesQueryError(
      `'granularity' must be one of ${GRANULARITIES.join('|')}`,
      'usage_granularity_invalid',
    );
  }
  const groupBy = sp.get('groupBy') ?? 'agent_group';
  if (!(GROUP_BYS as readonly string[]).includes(groupBy)) {
    throw new UsageSeriesQueryError(`'groupBy' must be one of ${GROUP_BYS.join('|')}`, 'usage_group_by_invalid');
  }
  const from = sp.get('from') ?? '';
  const to = sp.get('to') ?? '';
  if (!DATE_RE.test(from))
    throw new UsageSeriesQueryError(`'from' must be an ISO date (YYYY-MM-DD)`, 'usage_from_invalid');
  if (!DATE_RE.test(to)) throw new UsageSeriesQueryError(`'to' must be an ISO date (YYYY-MM-DD)`, 'usage_to_invalid');
  if (from > to) throw new UsageSeriesQueryError(`'from' must be <= 'to'`, 'usage_range_invalid');
  return { granularity: granularity as UsageGranularity, from, to, groupBy: groupBy as UsageGroupBy };
}

const LOCAL_DAY = `strftime('%Y-%m-%d', created_at, '+8 hours')`;
const LOCAL_MONTH = `strftime('%Y-%m', created_at, '+8 hours')`;

const ESTIMATED_COST_SUM = `SUM(CASE WHEN cost_usd IS NOT NULL AND cost_estimated = 1 THEN cost_usd ELSE 0 END)`;

const ROLLUP_COLS = `
  COALESCE(SUM(tokens_in), 0)  AS tokens_in,
  COALESCE(SUM(tokens_out), 0) AS tokens_out,
  COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
  COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
  SUM(CASE WHEN cache_read_tokens IS NOT NULL THEN 1 ELSE 0 END) AS cache_read_known_turns,
  SUM(CASE WHEN cache_write_tokens IS NOT NULL THEN 1 ELSE 0 END) AS cache_write_known_turns,
  COALESCE(SUM(cost_usd), 0)   AS cost_usd,
  COALESCE(${ESTIMATED_COST_SUM}, 0) AS estimated_cost_usd,
  SUM(CASE WHEN cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS cost_rows,
  COUNT(*) AS turn_count`;

interface RollupAgg {
  tokens_in: number | null;
  tokens_out: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cache_read_known_turns: number | null;
  cache_write_known_turns: number | null;
  cost_usd: number | null;
  estimated_cost_usd: number | null;
  cost_rows: number | null;
  turn_count: number | null;
}

function aggToLensRollup(a: RollupAgg | undefined): UsageLensRollup {
  return {
    ...aggToRollup(a),
    cacheReadTokens: a?.cache_read_tokens ?? 0,
    cacheWriteTokens: a?.cache_write_tokens ?? 0,
    cacheReadKnownTurns: a?.cache_read_known_turns ?? 0,
    cacheWriteKnownTurns: a?.cache_write_known_turns ?? 0,
    costKnownTurns: a?.cost_rows ?? 0,
    unpricedTurns: Math.max(0, (a?.turn_count ?? 0) - (a?.cost_rows ?? 0)),
    hasPreCutoverTurns: false,
  };
}

function aggToRollup(a: RollupAgg | undefined): UsageRollup {
  return {
    tokensIn: a?.tokens_in ?? 0,
    tokensOut: a?.tokens_out ?? 0,
    costUsd: a?.cost_usd ?? 0,
    costKnown: (a?.cost_rows ?? 0) > 0,
    estimatedCostUsd: a?.estimated_cost_usd ?? 0,
    turnCount: a?.turn_count ?? 0,
  };
}

function keyExpr(groupBy: UsageGroupBy): string {
  switch (groupBy) {
    case 'agent_group':
      return `agent_group_id`;
    case 'provider':
      return `COALESCE(provider, '(unknown)')`;
    case 'model':
      return `COALESCE(model_id, '(unknown)')`;
    case 'kind':
      return `COALESCE(kind, '(unknown)')`;
  }
}

const MODEL_ATTRIBUTION = `
  SELECT t.usage_uuid, t.created_at, t.cost_estimated, t.agent_group_id,
         m.model_id AS model_id,
         m.tokens_in, m.tokens_out, m.cache_read_tokens, m.cache_write_tokens, m.cost_usd,
         0 AS approximate
    FROM usage_turns t
    JOIN usage_turn_models m ON m.usage_uuid = t.usage_uuid
  UNION ALL
  SELECT t.usage_uuid, t.created_at, t.cost_estimated, t.agent_group_id,
         COALESCE(t.model_id, '(unknown)') AS model_id,
         t.tokens_in, t.tokens_out, t.cache_read_tokens, t.cache_write_tokens, t.cost_usd,
         1 AS approximate
    FROM usage_turns t
   WHERE NOT EXISTS (SELECT 1 FROM usage_turn_models m WHERE m.usage_uuid = t.usage_uuid)`;

export function queryUsageSeries(q: UsageSeriesQuery): UsageSeriesRow[] {
  const bucketExpr = q.granularity === 'day' ? LOCAL_DAY : LOCAL_MONTH;
  const byModel = q.groupBy === 'model';
  const source = byModel ? `(${MODEL_ATTRIBUTION})` : `usage_turns`;
  const key = byModel ? `model_id` : keyExpr(q.groupBy);
  const turnCount = byModel ? `COUNT(DISTINCT usage_uuid)` : `COUNT(*)`;
  const unpriced = byModel
    ? `COUNT(DISTINCT CASE WHEN cost_usd IS NULL THEN usage_uuid END)`
    : `SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END)`;
  const rows = getDb()
    .prepare(
      `SELECT ${bucketExpr} AS bucket,
              ${key} AS key,
              COALESCE(SUM(tokens_in), 0)  AS tokens_in,
              COALESCE(SUM(tokens_out), 0) AS tokens_out,
              COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
              COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
              SUM(CASE WHEN cache_read_tokens IS NOT NULL THEN 1 ELSE 0 END) AS cache_read_known_turns,
              SUM(CASE WHEN cache_write_tokens IS NOT NULL THEN 1 ELSE 0 END) AS cache_write_known_turns,
              COALESCE(SUM(cost_usd), 0)   AS cost_usd,
              COALESCE(${ESTIMATED_COST_SUM}, 0) AS estimated_cost_usd,
              SUM(CASE WHEN cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS cost_rows,
              ${unpriced} AS unpriced_turns,
              ${turnCount} AS turns
         FROM ${source}
        WHERE ${LOCAL_DAY} >= ? AND ${LOCAL_DAY} <= ?${q.agentGroupId === undefined ? '' : ' AND agent_group_id = ?'}
        GROUP BY bucket, key
        ORDER BY bucket ASC, tokens_in DESC, key ASC`,
    )
    .all(q.from, q.to, ...(q.agentGroupId === undefined ? [] : [q.agentGroupId])) as Array<{
    bucket: string;
    key: string;
    tokens_in: number;
    tokens_out: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    cache_read_known_turns: number;
    cache_write_known_turns: number;
    cost_usd: number;
    estimated_cost_usd: number;
    cost_rows: number;
    unpriced_turns: number;
    turns: number;
  }>;
  return rows.map((r) => ({
    bucket: r.bucket,
    key: r.key,
    tokensIn: r.tokens_in,
    tokensOut: r.tokens_out,
    cacheReadTokens: r.cache_read_tokens,
    cacheWriteTokens: r.cache_write_tokens,
    cacheReadKnownTurns: r.cache_read_known_turns,
    cacheWriteKnownTurns: r.cache_write_known_turns,
    costUsd: r.cost_usd,
    costKnownTurns: r.cost_rows,
    estimatedCostUsd: r.estimated_cost_usd,
    unpricedTurns: r.unpriced_turns,
    turns: r.turns,
  }));
}

function rollupWhere(whereSql: string, params: unknown[]): UsageLensRollup {
  const agg = getDb()
    .prepare(`SELECT ${ROLLUP_COLS} FROM usage_turns WHERE ${whereSql}`)
    .get(...params) as RollupAgg | undefined;
  return aggToLensRollup(agg);
}

function rollupWithCutoverFlag(whereSql: string, params: unknown[]): UsageLensRollup {
  const rollup = rollupWhere(whereSql, params);
  const row = getDb()
    .prepare(`SELECT EXISTS(SELECT 1 FROM usage_turns WHERE (${whereSql}) AND created_at < ?) AS has_pre_cutover_turns`)
    .get(...params, USAGE_ACCOUNTING_CUTOVER_AT) as { has_pre_cutover_turns: number };
  return { ...rollup, hasPreCutoverTurns: row.has_pre_cutover_turns > 0 };
}

function shanghaiDay(ms: number): string {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
}

export function queryUsageSummary(opts: { nowMs: number; agentGroupId?: string }): UsageSummary {
  const today = shanghaiDay(opts.nowMs);
  const month = today.slice(0, 7);
  const sevenAgo = shanghaiDay(opts.nowMs - 6 * 86_400_000);
  const group = opts.agentGroupId;
  const scoped = (whereSql: string, params: unknown[]): UsageLensRollup =>
    group === undefined
      ? rollupWithCutoverFlag(whereSql, params)
      : rollupWithCutoverFlag(`(${whereSql}) AND agent_group_id = ?`, [...params, group]);
  const todayRollup = scoped(`${LOCAL_DAY} = ?`, [today]);
  const last7dRollup = scoped(`${LOCAL_DAY} >= ? AND ${LOCAL_DAY} <= ?`, [sevenAgo, today]);
  const thisMonthRollup = scoped(`${LOCAL_MONTH} = ?`, [month]);
  const allTimeRollup = scoped(`1 = 1`, []);
  return {
    today: todayRollup,
    last7d: last7dRollup,
    thisMonth: thisMonthRollup,
    allTime: allTimeRollup,
    usageAccountingCutoverAt: USAGE_ACCOUNTING_CUTOVER_AT,
    hasPreCutoverTurns: allTimeRollup.hasPreCutoverTurns,
  };
}

interface SessionTurnRow {
  usage_uuid: string;
  turn_id: string | null;
  created_at: string;
  kind: string | null;
  provider: string | null;
  model_id: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
  cost_estimated: number;
  usage_json: string | null;
}

export const SESSION_USAGE_DEFAULT_LIMIT = 200;
export const SESSION_USAGE_MAX_LIMIT = 1000;

export interface SessionUsagePageQuery {
  limit: number;
  before: { createdAt: string; id: number } | null;
}

function encodeSessionUsageCursor(createdAt: string, id: number): string {
  return Buffer.from(JSON.stringify({ v: 1, createdAt, id }), 'utf8').toString('base64url');
}

export function parseSessionUsageQuery(sp: URLSearchParams): SessionUsagePageQuery {
  const rawLimit = sp.get('limit');
  let limit = SESSION_USAGE_DEFAULT_LIMIT;
  if (rawLimit !== null) {
    const parsed = Number(rawLimit);
    if (!Number.isInteger(parsed) || parsed < 1) throw new InvalidQueryError('limit must be a positive integer');
    limit = Math.min(parsed, SESSION_USAGE_MAX_LIMIT);
  }
  const rawCursor = sp.get('cursor');
  if (!rawCursor) return { limit, before: null };
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(rawCursor, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidQueryError('cursor is not a session usage cursor');
  }
  const cursor = decoded as { v?: unknown; createdAt?: unknown; id?: unknown } | null;
  if (
    !cursor ||
    cursor.v !== 1 ||
    typeof cursor.createdAt !== 'string' ||
    typeof cursor.id !== 'number' ||
    !Number.isInteger(cursor.id)
  ) {
    throw new InvalidQueryError('cursor is not a session usage cursor');
  }
  return { limit, before: { createdAt: cursor.createdAt, id: cursor.id } };
}

export function queryUsageSessionTurns(
  sessionId: string,
  query: SessionUsagePageQuery = { limit: SESSION_USAGE_DEFAULT_LIMIT, before: null },
): LedgerSessionUsageResult {
  let rows: Array<SessionTurnRow & { id: number }>;
  let hasMoreRows = false;
  let totals: {
    rowCount: number;
    tokensIn: number | null;
    tokensOut: number | null;
    costUsd: number | null;
    estimated: number | null;
  };
  const modelsByUsage = new Map<string, string[]>();
  try {
    const db = getDb();
    const page = db
      .prepare(
        `SELECT id, usage_uuid, turn_id, created_at, kind, provider, model_id,
                tokens_in, tokens_out, cache_read_tokens, cache_write_tokens,
                cost_usd, cost_estimated, usage_json
           FROM usage_turns
          WHERE session_id = @sessionId
            AND (@beforeCreatedAt IS NULL
                 OR created_at < @beforeCreatedAt
                 OR (created_at = @beforeCreatedAt AND id < @beforeId))
          ORDER BY created_at DESC, id DESC
          LIMIT @limit`,
      )
      .all({
        sessionId,
        beforeCreatedAt: query.before?.createdAt ?? null,
        beforeId: query.before?.id ?? null,
        limit: query.limit + 1,
      }) as Array<SessionTurnRow & { id: number }>;
    rows = page.slice(0, query.limit).reverse();
    hasMoreRows = page.length > query.limit;
    totals = db
      .prepare(
        `SELECT COUNT(*) AS rowCount,
                SUM(COALESCE(tokens_in, 0)) AS tokensIn,
                SUM(COALESCE(tokens_out, 0)) AS tokensOut,
                SUM(cost_usd) AS costUsd,
                MAX(CASE WHEN cost_usd IS NOT NULL AND cost_estimated = 1 THEN 1 ELSE 0 END) AS estimated
           FROM usage_turns
          WHERE session_id = ?`,
      )
      .get(sessionId) as typeof totals;
    if (rows.length > 0) {
      const models = db
        .prepare(
          `SELECT usage_uuid, model_id FROM usage_turn_models
            WHERE usage_uuid IN (${rows.map(() => '?').join(',')})
            ORDER BY model_id`,
        )
        .all(...rows.map((row) => row.usage_uuid)) as Array<{ usage_uuid: string; model_id: string }>;
      for (const model of models) {
        const ids = modelsByUsage.get(model.usage_uuid) ?? [];
        ids.push(model.model_id);
        modelsByUsage.set(model.usage_uuid, ids);
      }
    }
  } catch (err) {
    return {
      turns: [],
      hasMore: false,
      nextCursor: null,
      total: { tokensIn: 0, tokensOut: 0, costUsd: null, costEstimated: false, turnCount: 0 },
      readError: err instanceof Error ? err.message : String(err),
      readFailure: productFailure('session_read_failed', {}),
    };
  }

  const turns: LedgerSessionUsageTurn[] = rows.map((r) => ({
    usageUuid: r.usage_uuid,
    turnId: r.turn_id,
    createdAt: r.created_at,
    kind: r.kind,
    provider: r.provider ?? parseBreakdown(r.usage_json)?.provider ?? null,
    modelId: r.model_id,
    modelIds: modelsByUsage.get(r.usage_uuid) ?? (r.model_id ? [r.model_id] : []),
    tokensIn: r.tokens_in,
    tokensOut: r.tokens_out,
    cacheReadTokens: r.cache_read_tokens,
    cacheWriteTokens: r.cache_write_tokens,
    costUsd: r.cost_usd,
    costEstimated: r.cost_estimated === 1,
    breakdown: parseBreakdown(r.usage_json)?.breakdown ?? [],
  }));
  const oldest = rows[0];

  return {
    turns,
    hasMore: hasMoreRows,
    nextCursor: hasMoreRows && oldest ? encodeSessionUsageCursor(oldest.created_at, oldest.id) : null,
    total: {
      tokensIn: totals.tokensIn ?? 0,
      tokensOut: totals.tokensOut ?? 0,
      costUsd: totals.costUsd,
      costEstimated: totals.estimated === 1,
      turnCount: totals.rowCount,
    },
    readError: null,
  };
}

export function queryUsageKpiRollup(
  opts: { windowHours?: number; nowMs: number; topGroups?: number } = { nowMs: 0 },
): RuntimeBoardUsage {
  const windowHours = opts.windowHours ?? 24;
  const topGroups = opts.topGroups ?? 8;
  const cutoff = new Date(opts.nowMs - windowHours * 3600_000).toISOString();

  try {
    const db = getDb();
    const total = db.prepare(`SELECT ${ROLLUP_COLS} FROM usage_turns WHERE created_at >= ?`).get(cutoff) as
      RollupAgg | undefined;

    const byGroupRows = db
      .prepare(
        `SELECT agent_group_id AS actor, ${ROLLUP_COLS}
           FROM usage_turns
          WHERE created_at >= ?
          GROUP BY agent_group_id
          ORDER BY (COALESCE(SUM(tokens_in), 0) + COALESCE(SUM(tokens_out), 0)) DESC
          LIMIT ?`,
      )
      .all(cutoff, topGroups) as Array<RollupAgg & { actor: string }>;

    return {
      windowHours,
      total: aggToRollup(total),
      byActor: byGroupRows.map((r) => ({ actor: r.actor, ...aggToRollup(r) })),
      readError: null,
    };
  } catch (err) {
    return {
      windowHours,
      total: aggToRollup(undefined),
      byActor: [],
      readError: err instanceof Error ? err.message : String(err),
    };
  }
}

interface ParsedUsageJson {
  provider: string;
  breakdown: UsageBreakdownRow[];
}

function parseBreakdown(raw: string | null): ParsedUsageJson | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as { provider?: unknown; breakdown?: unknown };
    const breakdown = Array.isArray(o.breakdown)
      ? (o.breakdown as unknown[])
          .filter((b): b is { key: string; label: string; value: number } => {
            const x = b as { key?: unknown; label?: unknown; value?: unknown };
            return typeof x.key === 'string' && typeof x.label === 'string' && typeof x.value === 'number';
          })
          .map((b) => ({ key: b.key, label: b.label, value: b.value }))
      : [];
    return { provider: typeof o.provider === 'string' ? o.provider : 'unknown', breakdown };
  } catch {
    return null;
  }
}

export function usageAccountingCutoverAt(): string {
  return USAGE_ACCOUNTING_CUTOVER_AT;
}
