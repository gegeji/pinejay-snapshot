import { CACHE_READ_KEYS, CACHE_WRITE_KEYS } from '../contracts/shared/usage-record.js';

export interface UsageCacheTokens {
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
}

export function cacheTokensFromBreakdown(value: unknown): UsageCacheTokens {
  if (!Array.isArray(value)) return { cacheReadTokens: null, cacheWriteTokens: null };

  let cacheReadTokens: number | null = null;
  let cacheWriteTokens: number | null = null;
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue;
    const row = item as { key?: unknown; value?: unknown };
    if (typeof row.key !== 'string' || typeof row.value !== 'number' || !Number.isFinite(row.value) || row.value < 0) {
      continue;
    }
    if (CACHE_READ_KEYS.has(row.key)) cacheReadTokens = row.value;
    if (CACHE_WRITE_KEYS.has(row.key)) cacheWriteTokens = row.value;
  }
  return { cacheReadTokens, cacheWriteTokens };
}

export function cacheTokensFromUsageJson(raw: string | null): UsageCacheTokens {
  if (!raw) return { cacheReadTokens: null, cacheWriteTokens: null };
  try {
    const parsed = JSON.parse(raw) as { breakdown?: unknown };
    return cacheTokensFromBreakdown(parsed?.breakdown);
  } catch {
    return { cacheReadTokens: null, cacheWriteTokens: null };
  }
}

export interface UsageModelSplit {
  modelId: string;
  tokensIn: number | null;
  tokensOut: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costUsd: number | null;
}

function optNonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function modelSplitsFromUsageJson(raw: string | null): UsageModelSplit[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const modelUsage = (parsed as { rawUsage?: { modelUsage?: unknown } })?.rawUsage?.modelUsage;
  if (modelUsage === null || typeof modelUsage !== 'object') return [];

  const splits: UsageModelSplit[] = [];
  for (const [modelId, value] of Object.entries(modelUsage as Record<string, unknown>)) {
    if (!modelId || value === null || typeof value !== 'object') continue;
    const entry = value as Record<string, unknown>;
    const input = optNonNegative(entry.inputTokens);
    const cacheRead = optNonNegative(entry.cacheReadInputTokens);
    const cacheWrite = optNonNegative(entry.cacheCreationInputTokens);
    const output = optNonNegative(entry.outputTokens);
    if (input === null && cacheRead === null && cacheWrite === null && output === null) continue;
    splits.push({
      modelId,
      tokensIn: (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0),
      tokensOut: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      costUsd: optNonNegative(entry.costUSD),
    });
  }
  return splits;
}
