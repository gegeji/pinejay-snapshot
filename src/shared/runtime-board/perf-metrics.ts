export const DURATION_BOUNDS_MS = [50, 100, 250, 500, 1000, 2500, 5000, 10000] as const;
export const RETENTION_MINUTES = 24 * 60;
const MAX_SERIES_PER_MINUTE = 400;
const OVERFLOW_NAME = '(other)';
const MINUTE_MS = 60_000;

export type PerfKind = 'request' | 'upstream' | 'page' | 'resource';

interface Series {
  kind: PerfKind;
  name: string;
  variant: string;
  count: number;
  totalMs: number;
  maxMs: number;
  bins: number[];
  outcomes: Record<string, number>;
  bytes: number;
}

const minutes = new Map<number, Map<string, Series>>();
let lastPrunedMinute = 0;

export interface PerfSample {
  kind: PerfKind;
  name: string;
  variant?: string;
  durationMs: number;
  outcome?: string;
  bytes?: number;
  nowMs?: number;
}

function binIndex(durationMs: number): number {
  const index = DURATION_BOUNDS_MS.findIndex((bound) => durationMs <= bound);
  return index === -1 ? DURATION_BOUNDS_MS.length : index;
}

function prune(minute: number): void {
  if (minute === lastPrunedMinute) return;
  lastPrunedMinute = minute;
  const oldest = minute - RETENTION_MINUTES;
  for (const key of minutes.keys()) if (key <= oldest) minutes.delete(key);
}

export function recordPerfSample(sample: PerfSample): void {
  const duration = Number.isFinite(sample.durationMs) ? Math.max(0, sample.durationMs) : 0;
  const minute = Math.floor((sample.nowMs ?? Date.now()) / MINUTE_MS);
  prune(minute);
  let bucket = minutes.get(minute);
  if (!bucket) minutes.set(minute, (bucket = new Map()));
  const variant = sample.variant ?? '';
  let key = `${sample.kind}\u0000${sample.name}\u0000${variant}`;
  let name = sample.name;
  if (!bucket.has(key) && bucket.size >= MAX_SERIES_PER_MINUTE) {
    name = OVERFLOW_NAME;
    key = `${sample.kind}\u0000${OVERFLOW_NAME}\u0000${variant}`;
  }
  let series = bucket.get(key);
  if (!series) {
    series = {
      kind: sample.kind,
      name,
      variant,
      count: 0,
      totalMs: 0,
      maxMs: 0,
      bins: new Array<number>(DURATION_BOUNDS_MS.length + 1).fill(0),
      outcomes: {},
      bytes: 0,
    };
    bucket.set(key, series);
  }
  series.count += 1;
  series.totalMs += duration;
  series.maxMs = Math.max(series.maxMs, duration);
  series.bins[binIndex(duration)] += 1;
  if (sample.outcome) series.outcomes[sample.outcome] = (series.outcomes[sample.outcome] ?? 0) + 1;
  if (sample.bytes !== undefined && Number.isFinite(sample.bytes)) series.bytes += Math.max(0, sample.bytes);
}

export interface PerfSummaryRow {
  name: string;
  variant: string;
  count: number;
  totalMs: number;
  avgMs: number;
  maxMs: number;
  p50Ms: number;
  p95Ms: number;
  bins: number[];
  outcomes: Record<string, number>;
  bytes: number;
}

export interface PerfSummary {
  generatedAt: string;
  windowMinutes: number;
  retentionMinutes: number;
  boundsMs: readonly number[];
  requests: PerfSummaryRow[];
  upstream: PerfSummaryRow[];
  pages: PerfSummaryRow[];
  resources: PerfSummaryRow[];
}

function percentile(bins: number[], count: number, maxMs: number, fraction: number): number {
  const target = Math.ceil(count * fraction);
  let seen = 0;
  for (let i = 0; i < bins.length; i++) {
    seen += bins[i];
    if (seen >= target) return i < DURATION_BOUNDS_MS.length ? Math.min(DURATION_BOUNDS_MS[i], maxMs) : maxMs;
  }
  return maxMs;
}

export function summarizePerf(windowMinutes: number, nowMs: number = Date.now()): PerfSummary {
  const window = Math.min(Math.max(1, Math.floor(windowMinutes) || 1), RETENTION_MINUTES);
  const current = Math.floor(nowMs / MINUTE_MS);
  const merged = new Map<string, Series>();
  for (const [minute, bucket] of minutes) {
    if (minute > current || minute <= current - window) continue;
    for (const [key, series] of bucket) {
      const into = merged.get(key);
      if (!into) {
        merged.set(key, { ...series, bins: [...series.bins], outcomes: { ...series.outcomes } });
        continue;
      }
      into.count += series.count;
      into.totalMs += series.totalMs;
      into.maxMs = Math.max(into.maxMs, series.maxMs);
      into.bytes += series.bytes;
      series.bins.forEach((n, i) => (into.bins[i] += n));
      for (const [outcome, n] of Object.entries(series.outcomes))
        into.outcomes[outcome] = (into.outcomes[outcome] ?? 0) + n;
    }
  }
  const rows: Record<PerfKind, PerfSummaryRow[]> = { request: [], upstream: [], page: [], resource: [] };
  for (const s of merged.values()) {
    rows[s.kind].push({
      name: s.name,
      variant: s.variant,
      count: s.count,
      totalMs: Math.round(s.totalMs * 10) / 10,
      avgMs: Math.round((s.totalMs / s.count) * 10) / 10,
      maxMs: Math.round(s.maxMs * 10) / 10,
      p50Ms: percentile(s.bins, s.count, s.maxMs, 0.5),
      p95Ms: percentile(s.bins, s.count, s.maxMs, 0.95),
      bins: s.bins,
      outcomes: s.outcomes,
      bytes: s.bytes,
    });
  }
  const byWeight = (a: PerfSummaryRow, b: PerfSummaryRow): number =>
    b.totalMs - a.totalMs || a.name.localeCompare(b.name) || a.variant.localeCompare(b.variant);
  return {
    generatedAt: new Date(nowMs).toISOString(),
    windowMinutes: window,
    retentionMinutes: RETENTION_MINUTES,
    boundsMs: DURATION_BOUNDS_MS,
    requests: rows.request.sort(byWeight),
    upstream: rows.upstream.sort(byWeight),
    pages: rows.page.sort(byWeight),
    resources: rows.resource.sort(byWeight),
  };
}

export function heldPerfMinutes(): number {
  return minutes.size;
}

export function resetPerfMetrics(): void {
  minutes.clear();
  lastPrunedMinute = 0;
}
