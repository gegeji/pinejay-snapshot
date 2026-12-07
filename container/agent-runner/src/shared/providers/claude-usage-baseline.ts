import fs from 'fs';

import type { ClaudeCumulativeBaseline, ClaudeModelCounters, ProviderUsage } from './types.js';

const MAX_TOKEN_VALUE = 1e15;
const MAX_COST_USD = 1e9;

function finiteAtMost(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max;
}

function costStateModel(value: unknown): ClaudeModelCounters | null {
  if (value === null || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const fields = [
    'inputTokens',
    'outputTokens',
    'cacheReadInputTokens',
    'cacheCreationInputTokens',
    'webSearchRequests',
  ] as const;
  if (!fields.every((field) => finiteAtMost(v[field], MAX_TOKEN_VALUE))) return null;
  if (!finiteAtMost(v.costUSD, MAX_TOKEN_VALUE)) return null;
  return {
    inputTokens: v.inputTokens as number,
    outputTokens: v.outputTokens as number,
    cacheReadInputTokens: v.cacheReadInputTokens as number,
    cacheCreationInputTokens: v.cacheCreationInputTokens as number,
    costUSD: v.costUSD as number,
  };
}

function parseCostState(line: string, sessionId: string): ClaudeCumulativeBaseline | null {
  let start = 0;
  while (start < line.length && line.charCodeAt(start) === 0) start++;
  let entry: unknown;
  try {
    entry = JSON.parse(line.slice(start));
  } catch {
    return null;
  }
  if (entry === null || typeof entry !== 'object') return null;
  const e = entry as Record<string, unknown>;
  if (e.type !== 'cost-state' || e.sessionId !== sessionId) return null;
  if (!finiteAtMost(e.totalCostUSD, MAX_COST_USD)) return null;
  if (e.modelUsage === null || typeof e.modelUsage !== 'object' || Array.isArray(e.modelUsage)) return null;
  const models: Record<string, ClaudeModelCounters> = {};
  for (const [id, value] of Object.entries(e.modelUsage as Record<string, unknown>)) {
    const counters = costStateModel(value);
    if (!counters) return null;
    models[id] = counters;
  }
  return { source: 'cost-state', costUsd: e.totalCostUSD, models, tokensSinceSplit: null };
}

export function readCostStateBaseline(
  transcriptPath: string | null,
  sessionId: string,
): ClaudeCumulativeBaseline | null {
  if (!transcriptPath) return null;
  let text: string;
  try {
    text = fs.readFileSync(transcriptPath, 'utf-8');
  } catch {
    return null;
  }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"cost-state"')) continue;
    const baseline = parseCostState(line, sessionId);
    if (baseline) return baseline;
  }
  return null;
}

export const NO_BASELINE: ClaudeCumulativeBaseline = {
  source: 'none',
  costUsd: null,
  models: {},
  tokensSinceSplit: null,
};

function splitOf(usage: ProviderUsage): Record<string, ClaudeModelCounters> | null {
  const modelUsage = usage.rawUsage?.modelUsage;
  if (modelUsage === null || typeof modelUsage !== 'object') return null;
  const models: Record<string, ClaudeModelCounters> = {};
  for (const [id, value] of Object.entries(modelUsage as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object') continue;
    const v = value as Record<string, unknown>;
    const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : 0);
    if (
      !['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'].some(
        (key) => typeof v[key] === 'number',
      )
    )
      continue;
    models[id] = {
      inputTokens: num(v.inputTokens),
      outputTokens: num(v.outputTokens),
      cacheReadInputTokens: num(v.cacheReadInputTokens),
      cacheCreationInputTokens: num(v.cacheCreationInputTokens),
      costUSD: num(v.costUSD),
    };
  }
  return Object.keys(models).length > 0 ? models : null;
}

function breakdownTokens(usage: ProviderUsage): NonNullable<ClaudeCumulativeBaseline['tokensSinceSplit']> {
  const value = (key: string) => usage.breakdown.find((item) => item.key === key)?.value ?? 0;
  return {
    input: value('input_tokens'),
    cacheRead: value('cache_read_input_tokens'),
    cacheWrite: value('cache_creation_input_tokens'),
    output: value('output_tokens'),
  };
}

function isEmptyResult(usage: ProviderUsage, split: Record<string, ClaudeModelCounters> | null): boolean {
  const tokens = breakdownTokens(usage);
  const splitEmpty =
    !split ||
    Object.values(split).every(
      (m) =>
        m.inputTokens === 0 &&
        m.outputTokens === 0 &&
        m.cacheReadInputTokens === 0 &&
        m.cacheCreationInputTokens === 0 &&
        m.costUSD === 0,
    );
  return (
    splitEmpty &&
    tokens.input === 0 &&
    tokens.cacheRead === 0 &&
    tokens.cacheWrite === 0 &&
    tokens.output === 0 &&
    !(usage.costUsd ?? 0)
  );
}

export class ClaudeUsageBaselineTracker {
  private current: ClaudeCumulativeBaseline;

  constructor(initial: ClaudeCumulativeBaseline | null) {
    this.current = initial ?? NO_BASELINE;
  }

  attach(usage: ProviderUsage): ProviderUsage {
    if (!usage.cumulative) return usage;
    const baseline = this.current;
    const split = splitOf(usage);
    if (!isEmptyResult(usage, split)) {
      if (split) {
        this.current = { source: 'previous-result', costUsd: usage.costUsd, models: split, tokensSinceSplit: null };
      } else {
        const before = baseline.tokensSinceSplit;
        const added = breakdownTokens(usage);
        this.current = {
          source: 'previous-result',
          costUsd: usage.costUsd,
          models: baseline.models,
          tokensSinceSplit: before
            ? {
                input: before.input + added.input,
                cacheRead: before.cacheRead + added.cacheRead,
                cacheWrite: before.cacheWrite + added.cacheWrite,
                output: before.output + added.output,
              }
            : added,
        };
      }
    }
    return { ...usage, cumulativeBaseline: baseline };
  }
}
