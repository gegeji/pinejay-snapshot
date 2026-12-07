export interface UsageCounters {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  costUsd: number | null;
  unpriced?: boolean;
}

export interface UsageSnapshot {
  models: Record<string, UsageCounters>;
  total: UsageCounters;
}

export interface UsageDelta {
  reset: boolean;
  zero: boolean;
  models: Record<string, UsageCounters>;
  total: UsageCounters;
}

const TOKEN_FIELDS = ['input', 'cacheRead', 'cacheWrite', 'output'] as const;

const COST_EPSILON = 1e-9;

function zeroCounters(): UsageCounters {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, costUsd: null };
}

function isZero(c: UsageCounters): boolean {
  return TOKEN_FIELDS.every((field) => c[field] === 0) && (c.costUsd === null || Math.abs(c.costUsd) < COST_EPSILON);
}

export function isEmptySnapshot(s: UsageSnapshot): boolean {
  return isZero(s.total) && Object.values(s.models).every(isZero);
}

function hasSplit(s: UsageSnapshot): boolean {
  return Object.keys(s.models).length > 0;
}

function costDecreased(prev: number | null, next: number | null): boolean {
  return prev !== null && next !== null && next < prev - COST_EPSILON;
}

function costDiff(prev: number | null, next: number | null): number | null {
  if (next === null || prev === null) return null;
  const diff = next - prev;
  return Math.abs(diff) < COST_EPSILON ? 0 : Math.max(0, diff);
}

function counterDiff(prev: UsageCounters, next: UsageCounters): UsageCounters {
  return {
    input: next.input - prev.input,
    cacheRead: next.cacheRead - prev.cacheRead,
    cacheWrite: next.cacheWrite - prev.cacheWrite,
    output: next.output - prev.output,
    costUsd: costDiff(prev.costUsd, next.costUsd),
  };
}

function sumCounters(list: UsageCounters[], fallbackCost: number | null): UsageCounters {
  const total = zeroCounters();
  let costKnown = list.length > 0;
  let cost = 0;
  for (const c of list) {
    for (const field of TOKEN_FIELDS) total[field] += c[field];
    if (c.costUsd === null) costKnown = false;
    else cost += c.costUsd;
  }
  total.costUsd = costKnown ? cost : fallbackCost;
  return total;
}

function withoutZeroModels(models: Record<string, UsageCounters>): Record<string, UsageCounters> {
  return Object.fromEntries(Object.entries(models).filter(([, c]) => !isZero(c)));
}

function markUnpriced(delta: UsageDelta, next: UsageSnapshot): UsageDelta {
  const unpriced = Object.keys(delta.models).filter((model) => next.models[model]?.unpriced);
  if (unpriced.length === 0) return delta;
  const models = { ...delta.models };
  for (const model of unpriced) models[model] = { ...models[model], costUsd: null };
  return { ...delta, models, total: { ...delta.total, costUsd: null } };
}

function asTurn(next: UsageSnapshot, reset: boolean): UsageDelta {
  if (!hasSplit(next)) {
    return { reset, zero: isZero(next.total), models: {}, total: { ...next.total } };
  }
  const models = withoutZeroModels(next.models);
  const total = sumCounters(Object.values(next.models), next.total.costUsd);
  return markUnpriced({ reset, zero: isZero(total), models, total }, next);
}

export type UsageTokens = Omit<UsageCounters, 'costUsd'>;

export const ZERO_TOKENS: UsageTokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

export function addTokens(a: UsageTokens, b: UsageTokens): UsageTokens {
  return {
    input: a.input + b.input,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    output: a.output + b.output,
  };
}

export interface UsageDiffBaselines {
  split?: UsageSnapshot | null;
  tokensSinceSplit?: UsageTokens;
}

function decrease(target: Record<string, UsageCounters>, order: string[], amount: UsageTokens): void {
  for (const field of TOKEN_FIELDS) {
    let left = amount[field];
    for (const model of order) {
      if (left <= 0) break;
      const take = Math.min(left, target[model][field]);
      target[model][field] -= take;
      left -= take;
    }
  }
}

function alignChildCosts(models: Record<string, UsageCounters>, order: string[], totalCost: number | null): void {
  if (totalCost === null || order.length === 0) return;
  const costs = order.map((m) => models[m].costUsd);
  if (costs.some((c) => c === null)) return;
  let excess = (costs as number[]).reduce((a, b) => a + b, 0) - totalCost;
  if (Math.abs(excess) < COST_EPSILON) return;
  if (excess < 0) {
    models[order[0]].costUsd = (models[order[0]].costUsd as number) - excess;
    return;
  }
  for (const model of order) {
    const cost = models[model].costUsd as number;
    const take = Math.min(cost, excess);
    models[model].costUsd = cost - take;
    excess -= take;
    if (excess < COST_EPSILON) break;
  }
}

function tokenWeight(c: UsageCounters): number {
  return billedInput(c) + c.output;
}

export function diffUsageSnapshots(
  prev: UsageSnapshot | null,
  next: UsageSnapshot,
  baselines: UsageDiffBaselines = {},
): UsageDelta {
  if (prev === null || isEmptySnapshot(prev)) return asTurn(next, true);
  if (costDecreased(prev.total.costUsd, next.total.costUsd)) return asTurn(next, true);

  if (!hasSplit(next)) {
    const total: UsageCounters = { ...next.total, costUsd: costDiff(prev.total.costUsd, next.total.costUsd) };
    return { reset: false, zero: isZero(total), models: {}, total };
  }

  const split = baselines.split !== undefined ? baselines.split : hasSplit(prev) ? prev : null;
  const since = baselines.tokensSinceSplit ?? ZERO_TOKENS;
  if (split) {
    for (const [model, before] of Object.entries(split.models)) {
      const after = next.models[model];
      if (!after || TOKEN_FIELDS.some((field) => after[field] < before[field])) return asTurn(next, true);
    }
  }

  const models: Record<string, UsageCounters> = {};
  for (const [model, after] of Object.entries(next.models)) {
    const before = split?.models[model];
    models[model] = before ? counterDiff(before, after) : { ...after };
  }
  const order = Object.keys(models).sort(
    (a, b) => tokenWeight(models[b]) - tokenWeight(models[a]) || (a < b ? -1 : a > b ? 1 : 0),
  );
  decrease(models, order, since);
  const totalCost = costDiff(prev.total.costUsd, next.total.costUsd);
  const tokens = sumCounters(Object.values(models), null);
  const cost = totalCost ?? (prev.total.costUsd === null ? tokens.costUsd : null);
  alignChildCosts(models, order, cost);
  const total: UsageCounters = { ...tokens, costUsd: cost };
  return markUnpriced({ reset: false, zero: isZero(total), models: withoutZeroModels(models), total }, next);
}

export function snapshotCovers(later: UsageSnapshot, earlier: UsageSnapshot): boolean {
  if (later.total.costUsd === null || earlier.total.costUsd === null) return false;
  if (later.total.costUsd < earlier.total.costUsd - COST_EPSILON) return false;
  if (!hasSplit(later) || !hasSplit(earlier)) return true;
  return Object.entries(earlier.models).every(([model, before]) => {
    const after = later.models[model];
    return !!after && TOKEN_FIELDS.every((field) => after[field] >= before[field]);
  });
}

export function snapshotHasSplit(s: UsageSnapshot): boolean {
  return hasSplit(s);
}

export function snapshotTokens(s: UsageSnapshot): UsageTokens {
  const { input, cacheRead, cacheWrite, output } = s.total;
  return { input, cacheRead, cacheWrite, output };
}

export function billedInput(c: UsageCounters): number {
  return c.input + c.cacheRead + c.cacheWrite;
}

export function dominantDeltaModel(models: Record<string, UsageCounters>): string | null {
  let best: { id: string; tokens: number } | null = null;
  for (const [id, c] of Object.entries(models)) {
    const tokens = billedInput(c) + c.output;
    if (!best || tokens > best.tokens || (tokens === best.tokens && id < best.id)) best = { id, tokens };
  }
  return best?.id ?? null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function countersFromModelUsage(entry: Record<string, unknown>): UsageCounters | null {
  const input = num(entry.inputTokens);
  const cacheRead = num(entry.cacheReadInputTokens);
  const cacheWrite = num(entry.cacheCreationInputTokens);
  const output = num(entry.outputTokens);
  if (input === null && cacheRead === null && cacheWrite === null && output === null) return null;
  return {
    input: input ?? 0,
    cacheRead: cacheRead ?? 0,
    cacheWrite: cacheWrite ?? 0,
    output: output ?? 0,
    costUsd: num(entry.costUSD),
    ...(entry.costBasis === 'unknown' ? { unpriced: true } : {}),
  };
}

function countersFromBreakdown(breakdown: unknown, costUsd: unknown): UsageCounters | null {
  if (!Array.isArray(breakdown)) return null;
  const values = new Map<string, number>();
  for (const item of breakdown) {
    if (item === null || typeof item !== 'object') continue;
    const row = item as { key?: unknown; value?: unknown };
    const value = num(row.value);
    if (typeof row.key === 'string' && value !== null) values.set(row.key, value);
  }
  if (values.size === 0) return null;
  return {
    input: values.get('input_tokens') ?? 0,
    cacheRead: values.get('cache_read_input_tokens') ?? 0,
    cacheWrite: values.get('cache_creation_input_tokens') ?? 0,
    output: values.get('output_tokens') ?? 0,
    costUsd: num(costUsd),
  };
}

export function snapshotFromUsageJson(raw: string | null): UsageSnapshot | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const envelope = parsed as {
    cumulativeSnapshot?: { breakdown?: unknown; costUsd?: unknown };
    breakdown?: unknown;
    costUsd?: unknown;
    rawUsage?: { modelUsage?: unknown };
  };
  const top = envelope.cumulativeSnapshot ?? envelope;
  const models: Record<string, UsageCounters> = {};
  const modelUsage = envelope.rawUsage?.modelUsage;
  if (modelUsage !== null && typeof modelUsage === 'object') {
    for (const [id, value] of Object.entries(modelUsage as Record<string, unknown>)) {
      if (!id || value === null || typeof value !== 'object') continue;
      const counters = countersFromModelUsage(value as Record<string, unknown>);
      if (counters) models[id] = counters;
    }
  }
  const total = countersFromBreakdown(top.breakdown, top.costUsd);
  if (!total && Object.keys(models).length === 0) return null;
  return {
    models,
    total: total ?? sumCounters(Object.values(models), num(top.costUsd)),
  };
}

export interface ReportedBaselines {
  prev: UsageSnapshot | null;
  split: UsageSnapshot | null;
  tokensSinceSplit: UsageTokens;
}

function tokensFrom(value: unknown): UsageTokens {
  if (value === null || typeof value !== 'object') return ZERO_TOKENS;
  const v = value as Record<string, unknown>;
  return {
    input: num(v.input) ?? 0,
    cacheRead: num(v.cacheRead) ?? 0,
    cacheWrite: num(v.cacheWrite) ?? 0,
    output: num(v.output) ?? 0,
  };
}

export function baselinesFromUsageJson(raw: string | null): ReportedBaselines | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const baseline = (parsed as { cumulativeBaseline?: unknown } | null)?.cumulativeBaseline;
  if (baseline === null || typeof baseline !== 'object') return null;
  const b = baseline as { source?: unknown; costUsd?: unknown; models?: unknown; tokensSinceSplit?: unknown };
  if (b.source !== 'cost-state' && b.source !== 'previous-result') {
    return { prev: null, split: null, tokensSinceSplit: ZERO_TOKENS };
  }
  const models: Record<string, UsageCounters> = {};
  if (b.models !== null && typeof b.models === 'object') {
    for (const [id, value] of Object.entries(b.models as Record<string, unknown>)) {
      if (!id || value === null || typeof value !== 'object') continue;
      const counters = countersFromModelUsage(value as Record<string, unknown>);
      if (counters) models[id] = counters;
    }
  }
  const tokensSinceSplit = tokensFrom(b.tokensSinceSplit);
  const splitTokens = Object.values(models).reduce<UsageTokens>(
    (sum, c) => addTokens(sum, { input: c.input, cacheRead: c.cacheRead, cacheWrite: c.cacheWrite, output: c.output }),
    ZERO_TOKENS,
  );
  const split: UsageSnapshot | null =
    Object.keys(models).length > 0
      ? { models, total: { ...splitTokens, costUsd: sumCounters(Object.values(models), null).costUsd } }
      : null;
  const prevTokens = addTokens(splitTokens, tokensSinceSplit);
  return {
    prev: { models, total: { ...prevTokens, costUsd: num(b.costUsd) } },
    split,
    tokensSinceSplit,
  };
}

export function deltaFromReportedBaseline(next: UsageSnapshot, raw: string | null): UsageDelta {
  const baselines = baselinesFromUsageJson(raw);
  if (!baselines) return diffUsageSnapshots(null, next);
  return diffUsageSnapshots(baselines.prev, next, {
    split: baselines.split,
    tokensSinceSplit: baselines.tokensSinceSplit,
  });
}

const DELTA_BREAKDOWN_LABELS: Record<string, string> = {
  input_tokens: 'Input (uncached)',
  cache_read_input_tokens: 'Cache read',
  cache_creation_input_tokens: 'Cache write',
  output_tokens: 'Output',
};

export function turnUsageJson(raw: string | null, delta: UsageDelta, modelId: string | null): string | null {
  if (!raw) return null;
  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== 'object') return raw;
    parsed = value as Record<string, unknown>;
  } catch {
    return raw;
  }
  const t = delta.total;
  const values: Record<string, number> = {
    input_tokens: t.input,
    cache_read_input_tokens: t.cacheRead,
    cache_creation_input_tokens: t.cacheWrite,
    output_tokens: t.output,
  };
  return JSON.stringify({
    ...parsed,
    tokensIn: billedInput(t),
    tokensOut: t.output,
    costUsd: t.costUsd,
    modelId,
    breakdown: Object.entries(DELTA_BREAKDOWN_LABELS).map(([key, label]) => ({ key, label, value: values[key] })),
    cumulativeSnapshot: {
      tokensIn: parsed.tokensIn ?? null,
      tokensOut: parsed.tokensOut ?? null,
      costUsd: parsed.costUsd ?? null,
      breakdown: parsed.breakdown ?? [],
    },
    deltaReset: delta.reset,
  });
}
