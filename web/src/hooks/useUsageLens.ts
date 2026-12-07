import { productFailure, type ProductFailure } from '../../../src/shared/i18n/product-errors';
import { ApiError, apiErrorFromBody } from '../lib/apiError';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../lib/apiFetch.js';

export type UsageGranularity = 'day' | 'month';
export type UsageGroupBy = 'agent_group' | 'model';

export interface UsageRollup {
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  costKnown: boolean;
  estimatedCostUsd: number;
  turnCount: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheReadKnownTurns: number;
  cacheWriteKnownTurns: number;
  costKnownTurns: number;
  unpricedTurns?: number;
  hasPreCutoverTurns?: boolean;
}

export interface UsageSummary {
  today: UsageRollup;
  last7d: UsageRollup;
  thisMonth: UsageRollup;
  allTime: UsageRollup;
  usageAccountingCutoverAt?: string;
  hasPreCutoverTurns?: boolean;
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
  unpricedTurns?: number;
  turns: number;
}

export function unpricedTurnsOf(value: {
  unpricedTurns?: number;
  costKnownTurns: number;
  turns?: number;
  turnCount?: number;
}): number {
  if (typeof value.unpricedTurns === 'number') return value.unpricedTurns;
  return Math.max(0, (value.turns ?? value.turnCount ?? 0) - value.costKnownTurns);
}

export interface UsageKeyTotal {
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

function emptyTotal(key: string): UsageKeyTotal {
  return {
    key,
    tokensIn: 0,
    tokensOut: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheReadKnownTurns: 0,
    cacheWriteKnownTurns: 0,
    costUsd: 0,
    costKnownTurns: 0,
    estimatedCostUsd: 0,
    unpricedTurns: 0,
    turns: 0,
  };
}

export function addUsageTotal(target: UsageKeyTotal, row: UsageSeriesRow | UsageKeyTotal): void {
  target.tokensIn += row.tokensIn;
  target.tokensOut += row.tokensOut;
  target.cacheReadTokens += row.cacheReadTokens;
  target.cacheWriteTokens += row.cacheWriteTokens;
  target.cacheReadKnownTurns += row.cacheReadKnownTurns;
  target.cacheWriteKnownTurns += row.cacheWriteKnownTurns;
  target.costUsd += row.costUsd;
  target.costKnownTurns += row.costKnownTurns;
  target.estimatedCostUsd += row.estimatedCostUsd;
  target.unpricedTurns += unpricedTurnsOf(row);
  target.turns += row.turns;
}

export function aggregateUsageByKey(series: readonly UsageSeriesRow[]): UsageKeyTotal[] {
  const totals = new Map<string, UsageKeyTotal>();
  for (const row of series) {
    let total = totals.get(row.key);
    if (!total) {
      total = emptyTotal(row.key);
      totals.set(row.key, total);
    }
    addUsageTotal(total, row);
  }
  return [...totals.values()].sort(
    (a, b) => b.tokensIn + b.tokensOut - (a.tokensIn + a.tokensOut) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
}

export function sumUsageTotals(key: string, totals: readonly UsageKeyTotal[]): UsageKeyTotal {
  const sum = emptyTotal(key);
  for (const total of totals) addUsageTotal(sum, total);
  return sum;
}

export interface UsageWindow {
  from: string;
  to: string;
}

export interface UseUsageLensResult {
  granularity: UsageGranularity;
  setGranularity: (g: UsageGranularity) => void;
  groupBy: UsageGroupBy;
  setGroupBy: (g: UsageGroupBy) => void;
  window: UsageWindow;
  buckets: string[];
  summary: UsageSummary | null;
  series: UsageSeriesRow[];
  loading: boolean;
  error: ProductFailure | null;
  refresh: () => Promise<void>;
}

export const USAGE_COLLECTION_START = '2026-06-30';

export function isPreCollectionBucket(bucket: string): boolean {
  const end = bucket.length === 7 ? `${bucket}-31` : bucket;
  return end < USAGE_COLLECTION_START;
}

const SHANGHAI_OFFSET_MS = 8 * 3600_000;
const DAY_MS = 86_400_000;

export function shanghaiDate(ms: number): string {
  return new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

export function usageWindow(granularity: UsageGranularity, nowMs: number): UsageWindow {
  const to = shanghaiDate(nowMs);
  if (granularity === 'day') {
    return { from: shanghaiDate(nowMs - 29 * DAY_MS), to };
  }
  let y = Number(to.slice(0, 4));
  let m = Number(to.slice(5, 7)) - 11;
  while (m <= 0) {
    m += 12;
    y -= 1;
  }
  return { from: `${y}-${String(m).padStart(2, '0')}-01`, to };
}

export function enumerateBuckets(granularity: UsageGranularity, from: string, to: string): string[] {
  if (granularity === 'day') {
    const out: string[] = [];
    const start = Date.parse(`${from}T00:00:00Z`);
    const end = Date.parse(`${to}T00:00:00Z`);
    if (Number.isNaN(start) || Number.isNaN(end)) return out;
    for (let t = start; t <= end; t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10));
    return out;
  }
  const out: string[] = [];
  let y = Number(from.slice(0, 4));
  let m = Number(from.slice(5, 7));
  const endY = Number(to.slice(0, 4));
  const endM = Number(to.slice(5, 7));
  while (y < endY || (y === endY && m <= endM)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

function seriesUrl(granularity: UsageGranularity, groupBy: UsageGroupBy, w: UsageWindow): string {
  const p = new URLSearchParams({ granularity, from: w.from, to: w.to, groupBy });
  return `/api/runtime-board/usage/series?${p.toString()}`;
}

export function useUsageLens(nowMs: number = Date.now()): UseUsageLensResult {
  const [granularity, setGranularity] = useState<UsageGranularity>('day');
  const [groupBy, setGroupBy] = useState<UsageGroupBy>('agent_group');
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [series, setSeries] = useState<UsageSeriesRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ProductFailure | null>(null);
  const reqId = useRef(0);

  const [pinnedNowMs] = useState(() => nowMs);
  const window = useMemo(() => usageWindow(granularity, pinnedNowMs), [granularity, pinnedNowMs]);
  const buckets = useMemo(
    () => enumerateBuckets(granularity, window.from, window.to),
    [granularity, window.from, window.to],
  );

  const refresh = useCallback(async () => {
    const id = ++reqId.current;
    setLoading(true);
    try {
      async function read<T>(url: string, code: 'usage_summary_read_failed' | 'usage_series_read_failed'): Promise<T> {
        try {
          const res = await apiFetch(url);
          const body = await res.json();
          if (!res.ok) throw apiErrorFromBody(res, body);
          if (
            code === 'usage_series_read_failed'
              ? !Array.isArray(body)
              : body === null ||
                typeof body !== 'object' ||
                Array.isArray(body) ||
                !['today', 'last7d', 'thisMonth', 'allTime'].every(
                  (key) =>
                    key in body &&
                    (body as Record<string, unknown>)[key] !== null &&
                    typeof (body as Record<string, unknown>)[key] === 'object',
                )
          )
            throw new Error('Invalid usage response');
          return body as T;
        } catch (error) {
          if (error instanceof ApiError && error.failure.code !== 'http_error') throw error;
          throw new ApiError(null, productFailure(code, {}), undefined, { cause: error });
        }
      }
      const [summaryJson, seriesJson] = await Promise.all([
        read<UsageSummary>('/api/runtime-board/usage/summary', 'usage_summary_read_failed'),
        read<UsageSeriesRow[]>(seriesUrl(granularity, groupBy, window), 'usage_series_read_failed'),
      ]);
      if (id !== reqId.current) return;
      setSummary(summaryJson);
      setSeries(seriesJson);
      setError(null);
    } catch (err) {
      if (id !== reqId.current) return;
      setError(err instanceof ApiError ? err.failure : productFailure('usage_summary_read_failed', {}));
    } finally {
      if (id === reqId.current) setLoading(false);
    }
  }, [granularity, groupBy, window]);

  useEffect(() => {
    void refresh();
    return () => {
      reqId.current++;
    };
  }, [refresh]);

  return {
    granularity,
    setGranularity,
    groupBy,
    setGroupBy,
    window,
    buckets,
    summary,
    series,
    loading,
    error,
    refresh,
  };
}
