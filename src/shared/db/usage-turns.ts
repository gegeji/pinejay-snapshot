import { capUtf8 } from '../util/text.js';
import { getDb } from './connection.js';
import { cacheTokensFromUsageJson, modelSplitsFromUsageJson, type UsageModelSplit } from './usage-breakdown.js';
import {
  billedInput,
  deltaFromReportedBaseline,
  dominantDeltaModel,
  snapshotFromUsageJson,
  turnUsageJson,
  type UsageCounters,
  type UsageDelta,
  type UsageSnapshot,
} from '../contracts/shared/usage-cumulative.js';

export interface UsageTurnRow {
  usage_uuid: string;
  created_at: string;
  agent_group_id: string;
  session_id: string;
  turn_id: string | null;
  kind: string | null;
  channel: string | null;
  provider: string | null;
  model_id: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
  cost_estimated: number;
  usage_json: string | null;
  provider_session_id?: string | null;
  cumulative?: number;
}

export type UsageInsertResult = 'inserted' | 'duplicate' | 'zero-delta';

export function insertUsageTurn(row: UsageTurnRow): UsageInsertResult {
  const db = getDb();
  const insertParent = db.prepare(
    `INSERT INTO usage_turns
       (usage_uuid, created_at, agent_group_id, session_id, turn_id, kind, channel,
        provider, model_id, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens,
        cost_usd, cost_estimated, usage_json, provider_session_id, cumulative_cost_usd)
     VALUES
       (@usage_uuid, @created_at, @agent_group_id, @session_id, @turn_id, @kind, @channel,
        @provider, @model_id, @tokens_in, @tokens_out, @cache_read_tokens, @cache_write_tokens,
        @cost_usd, @cost_estimated, @usage_json, @provider_session_id, @cumulative_cost_usd)
     ON CONFLICT(usage_uuid) DO NOTHING`,
  );
  const insertModel = db.prepare(
    `INSERT INTO usage_turn_models
       (usage_uuid, model_id, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, cost_usd)
     VALUES
       (@usage_uuid, @model_id, @tokens_in, @tokens_out, @cache_read_tokens, @cache_write_tokens, @cost_usd)
     ON CONFLICT(usage_uuid, model_id) DO NOTHING`,
  );
  return db.transaction((): UsageInsertResult => {
    let stored: StoredUsageTurn;
    if (isCumulativeSnapshot(row)) {
      if (db.prepare('SELECT 1 FROM usage_turns WHERE usage_uuid = ?').get(row.usage_uuid)) return 'duplicate';
      const delta = cumulativeDelta(row);
      if (delta.zero) return 'zero-delta';
      stored = deltaRow(row, delta);
    } else {
      stored = {
        parent: { ...row, provider_session_id: row.provider_session_id ?? null, cumulative_cost_usd: null },
        splits: modelSplitsFromUsageJson(row.usage_json),
      };
    }
    const parent: Partial<StoredUsageTurn['parent']> = { ...stored.parent };
    delete parent.cumulative;
    const inserted = insertParent.run(parent);
    if (inserted.changes === 0) return 'duplicate';
    for (const split of stored.splits) {
      insertModel.run({
        usage_uuid: row.usage_uuid,
        model_id: split.modelId,
        tokens_in: split.tokensIn,
        tokens_out: split.tokensOut,
        cache_read_tokens: split.cacheReadTokens,
        cache_write_tokens: split.cacheWriteTokens,
        cost_usd: split.costUsd,
      });
    }
    return 'inserted';
  })();
}

interface StoredUsageTurn {
  parent: UsageTurnRow & { provider_session_id: string | null; cumulative_cost_usd: number | null };
  splits: UsageModelSplit[];
}

function isCumulativeSnapshot(row: UsageTurnRow): row is UsageTurnRow & { provider_session_id: string } {
  return (
    row.cumulative === 1 &&
    row.provider === 'claude' &&
    typeof row.provider_session_id === 'string' &&
    row.provider_session_id.length > 0
  );
}

function snapshotFromColumns(row: UsageTurnRow): UsageSnapshot {
  const cacheRead = row.cache_read_tokens ?? 0;
  const cacheWrite = row.cache_write_tokens ?? 0;
  return {
    models: {},
    total: {
      input: Math.max(0, (row.tokens_in ?? 0) - cacheRead - cacheWrite),
      cacheRead,
      cacheWrite,
      output: row.tokens_out ?? 0,
      costUsd: row.cost_usd,
    },
  };
}

function cumulativeDelta(row: UsageTurnRow & { provider_session_id: string }): UsageDelta {
  const next = snapshotFromUsageJson(row.usage_json) ?? snapshotFromColumns(row);
  return deltaFromReportedBaseline(next, row.usage_json);
}

function splitFromCounters(modelId: string, c: UsageCounters): UsageModelSplit {
  return {
    modelId,
    tokensIn: billedInput(c),
    tokensOut: c.output,
    cacheReadTokens: c.cacheRead,
    cacheWriteTokens: c.cacheWrite,
    costUsd: c.costUsd,
  };
}

function deltaRow(row: UsageTurnRow & { provider_session_id: string }, delta: UsageDelta): StoredUsageTurn {
  const t = delta.total;
  const modelId = dominantDeltaModel(delta.models) ?? row.model_id;
  return {
    parent: {
      ...row,
      model_id: modelId,
      tokens_in: billedInput(t),
      tokens_out: t.output,
      cache_read_tokens: t.cacheRead,
      cache_write_tokens: t.cacheWrite,
      cost_usd: t.costUsd,
      cost_estimated: 0,
      usage_json: turnUsageJson(row.usage_json, delta, modelId),
      provider_session_id: row.provider_session_id,
      cumulative_cost_usd: row.cost_usd,
    },
    splits: Object.entries(delta.models).map(([id, c]) => splitFromCounters(id, c)),
  };
}

const USAGE_JSON_BYTE_CAP = 8 * 1024;

export interface AgentTraceUsageSource {
  turn_id: string;
  session_id: string;
  actor: string;
  created_at: string;
  completed_at: string | null;
  model_id: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  cost_usd: number | null;
  usage_json: string | null;
}

export function usageRowFromAgentTrace(t: AgentTraceUsageSource): UsageTurnRow {
  const parsed = parseUsageJson(t.usage_json);
  const cache = cacheTokensFromUsageJson(t.usage_json);
  return {
    usage_uuid: `backfill:${t.turn_id}`,
    created_at: t.completed_at ?? t.created_at,
    agent_group_id: 'chronicle_agent',
    session_id: t.session_id,
    turn_id: t.turn_id,
    kind: kindFromActor(t.actor),
    channel: null,
    provider: typeof parsed?.provider === 'string' ? parsed.provider : null,
    model_id: t.model_id,
    tokens_in: t.tokens_in,
    tokens_out: t.tokens_out,
    cache_read_tokens: cache.cacheReadTokens,
    cache_write_tokens: cache.cacheWriteTokens,
    cost_usd: t.cost_usd,
    cost_estimated: deriveCostEstimated(t.model_id, parsed) ? 1 : 0,
    usage_json: t.usage_json == null ? null : capUtf8(t.usage_json, USAGE_JSON_BYTE_CAP),
  };
}

export function backfillUsageTurnsFromAgentTraces(traces: AgentTraceUsageSource[]): {
  scanned: number;
  inserted: number;
} {
  const before = countUsageTurns();
  for (const t of traces) {
    insertUsageTurn(usageRowFromAgentTrace(t));
  }
  const after = countUsageTurns();
  return { scanned: traces.length, inserted: after - before };
}

function countUsageTurns(): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM usage_turns').get() as { n: number }).n;
}

export function getLastUsageTurnAt(agentGroupId: string): string | null {
  const row = getDb()
    .prepare('SELECT MAX(created_at) AS ts FROM usage_turns WHERE agent_group_id = ?')
    .get(agentGroupId) as { ts: string | null };
  return row.ts ?? null;
}

export function getActiveSessionCountSince(sinceIso: string): number {
  const row = getDb()
    .prepare('SELECT COUNT(DISTINCT session_id) AS n FROM usage_turns WHERE created_at >= ?')
    .get(sinceIso) as { n: number };
  return row.n;
}

function kindFromActor(actor: string): string | null {
  if (actor === '对话官') return 'chat';
  if (actor.startsWith('编纂官')) return 'task';
  return null;
}

function deriveCostEstimated(modelId: string | null, parsed: Record<string, unknown> | null): boolean {
  if (parsed && typeof parsed.costEstimated === 'boolean') return parsed.costEstimated;
  return modelId == null || !modelId.startsWith('claude');
}

function parseUsageJson(raw: string | null): Record<string, unknown> | null {
  if (raw == null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
