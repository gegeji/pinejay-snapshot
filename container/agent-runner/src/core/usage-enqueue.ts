import { randomUUID } from 'node:crypto';

import { CACHE_READ_KEYS, CACHE_WRITE_KEYS, USAGE_RECORD_KIND } from '@shared/usage-record.js';
import { writeMessageOut } from './db/messages-out.js';
import { getRuntimeContext } from './runtime-context.js';
import type { ProviderUsage } from '../shared/providers/types.js';

function writeUsageRecord(row: UsageLedgerRow): string {
  const msgId = randomUUID();
  writeMessageOut({ id: msgId, kind: USAGE_RECORD_KIND, content: JSON.stringify(row) });
  return msgId;
}

const USAGE_JSON_BYTE_CAP = 8 * 1024;

export interface UsageRecordInput {
  outcome: 'completed' | 'error';
  completed_at: string;
  turn_id: string | null;
  kind: string | null;
  channel: string | null;
  usage: ProviderUsage | null | undefined;
}

export interface UsageLedgerRow {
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
  /** Provider session of a cumulative snapshot (Claude SDK session_id), else null. */
  provider_session_id: string | null;
  /** 1 when the counters are a running total the host must turn into a delta. */
  cumulative: number;
}

export interface UsageEnqueueDeps {
  enqueue?: (row: UsageLedgerRow) => string;
  context?: () => { agentGroupId: string; sessionId: string };
}

function log(msg: string): void {
  console.error(`[usage-enqueue] ${msg}`);
}

export function enqueueUsageRecord(input: UsageRecordInput, deps: UsageEnqueueDeps = {}): string | null {
  const usage = input.usage;
  if (!usage) return null;

  const { agentGroupId, sessionId } = (deps.context ?? getRuntimeContext)();
  const enqueue = deps.enqueue ?? writeUsageRecord;
  const cache = cacheTokensFromBreakdown(usage.breakdown);

  const row: UsageLedgerRow = {
    usage_uuid: randomUUID(),
    created_at: input.completed_at,
    agent_group_id: agentGroupId,
    session_id: sessionId,
    turn_id: input.turn_id ?? null,
    kind: input.kind ?? null,
    channel: input.channel ?? null,
    provider: usage.provider ?? null,
    model_id: usage.modelId ?? null,
    tokens_in: usage.tokensIn ?? null,
    tokens_out: usage.tokensOut ?? null,
    cache_read_tokens: cache.cacheReadTokens,
    cache_write_tokens: cache.cacheWriteTokens,
    cost_usd: usage.costUsd ?? null,
    cost_estimated: usage.costEstimated ? 1 : 0,
    usage_json: serializeUsageJson(usage),
    provider_session_id: usage.providerSessionId ?? null,
    cumulative: usage.cumulative ? 1 : 0,
  };

  try {
    const msgId = enqueue(row);
    log(`usage_record enqueued (${input.outcome}) group=${agentGroupId} as ${msgId}`);
    return msgId;
  } catch (err) {
    log(`usage_record enqueue failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function cacheTokensFromBreakdown(breakdown: ProviderUsage['breakdown']): {
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
} {
  let cacheReadTokens: number | null = null;
  let cacheWriteTokens: number | null = null;
  for (const item of breakdown) {
    if (CACHE_READ_KEYS.has(item.key)) cacheReadTokens = item.value;
    if (CACHE_WRITE_KEYS.has(item.key)) cacheWriteTokens = item.value;
  }
  return { cacheReadTokens, cacheWriteTokens };
}

function serializeUsageJson(usage: ProviderUsage): string {
  const full = JSON.stringify(usage);
  if (Buffer.byteLength(full, 'utf8') <= USAGE_JSON_BYTE_CAP) return full;

  const compact: Record<string, unknown> = { ...usage, rawUsageTruncated: true };
  delete compact.rawUsage;
  const counters = usage.cumulative ? modelCounters(usage.rawUsage?.modelUsage) : null;
  if (counters) {
    const withCounters = JSON.stringify({ ...compact, rawUsage: { modelUsage: counters } });
    if (Buffer.byteLength(withCounters, 'utf8') <= USAGE_JSON_BYTE_CAP) return withCounters;
  }
  const withoutRaw = JSON.stringify(compact);
  if (Buffer.byteLength(withoutRaw, 'utf8') <= USAGE_JSON_BYTE_CAP) return withoutRaw;

  const minimal: Record<string, unknown> = {
    provider: usage.provider,
    tokensIn: usage.tokensIn,
    tokensOut: usage.tokensOut,
    costUsd: usage.costUsd,
    costEstimated: usage.costEstimated,
    modelId: usage.modelId ?? null,
    cumulative: usage.cumulative,
    providerSessionId: usage.providerSessionId,
    // The host cannot turn a cumulative snapshot into a turn without it.
    cumulativeBaseline: usage.cumulativeBaseline,
    rawUsageTruncated: true,
    breakdownTruncated: true,
    breakdown: [] as ProviderUsage['breakdown'],
  };
  const kept = minimal.breakdown as ProviderUsage['breakdown'];
  for (const item of usage.breakdown) {
    kept.push(item);
    if (Buffer.byteLength(JSON.stringify(minimal), 'utf8') > USAGE_JSON_BYTE_CAP) {
      kept.pop();
      break;
    }
  }
  return JSON.stringify(minimal);
}

const MODEL_COUNTER_KEYS = [
  'inputTokens',
  'outputTokens',
  'cacheReadInputTokens',
  'cacheCreationInputTokens',
  'costUSD',
  'costBasis',
] as const;

function modelCounters(modelUsage: unknown): Record<string, Record<string, unknown>> | null {
  if (modelUsage === null || typeof modelUsage !== 'object') return null;
  const out: Record<string, Record<string, unknown>> = {};
  for (const [id, entry] of Object.entries(modelUsage as Record<string, unknown>)) {
    if (entry === null || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    out[id] = Object.fromEntries(MODEL_COUNTER_KEYS.filter((key) => key in e).map((key) => [key, e[key]]));
  }
  return Object.keys(out).length > 0 ? out : null;
}
