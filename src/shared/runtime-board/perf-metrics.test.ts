import { beforeEach, describe, expect, it } from 'vitest';

import {
  DURATION_BOUNDS_MS,
  RETENTION_MINUTES,
  heldPerfMinutes,
  recordPerfSample,
  resetPerfMetrics,
  summarizePerf,
} from './perf-metrics.js';

const T0 = Date.UTC(2026, 10, 13, 12, 0, 0);
const MINUTE = 60_000;

beforeEach(() => resetPerfMetrics());

describe('perf aggregates', () => {
  it('counts per series with totals, the slowest sample, histogram bins and outcomes', () => {
    for (const durationMs of [10, 60, 300, 12_000]) {
      recordPerfSample({ kind: 'request', name: 'GET /a', durationMs, outcome: '2xx', bytes: 100, nowMs: T0 });
    }
    recordPerfSample({ kind: 'request', name: 'GET /a', durationMs: 20, outcome: '5xx', nowMs: T0 + MINUTE });
    const [row] = summarizePerf(10, T0 + MINUTE).requests;
    expect(row).toMatchObject({
      name: 'GET /a',
      count: 5,
      maxMs: 12_000,
      bytes: 400,
      outcomes: { '2xx': 4, '5xx': 1 },
    });
    expect(row.bins).toHaveLength(DURATION_BOUNDS_MS.length + 1);
    expect(row.bins).toEqual([2, 1, 0, 1, 0, 0, 0, 0, 1]);
    expect(row.p95Ms).toBe(12_000);
  });

  it('only sums the minutes inside the requested window', () => {
    recordPerfSample({ kind: 'upstream', name: 'src', durationMs: 5, nowMs: T0 });
    recordPerfSample({ kind: 'upstream', name: 'src', durationMs: 5, nowMs: T0 + 30 * MINUTE });
    expect(summarizePerf(10, T0 + 30 * MINUTE).upstream[0].count).toBe(1);
    expect(summarizePerf(60, T0 + 30 * MINUTE).upstream[0].count).toBe(2);
  });

  it('drops minutes older than the retention window on the next write', () => {
    recordPerfSample({ kind: 'request', name: 'GET /a', durationMs: 1, nowMs: T0 });
    recordPerfSample({ kind: 'request', name: 'GET /a', durationMs: 1, nowMs: T0 + (RETENTION_MINUTES - 1) * MINUTE });
    expect(heldPerfMinutes()).toBe(2);
    recordPerfSample({ kind: 'request', name: 'GET /a', durationMs: 1, nowMs: T0 + (RETENTION_MINUTES + 1) * MINUTE });
    expect(heldPerfMinutes()).toBe(2);
    expect(summarizePerf(RETENTION_MINUTES, T0 + (RETENTION_MINUTES + 1) * MINUTE).requests[0].count).toBe(2);
  });

  it('folds series beyond the per-minute cap into one overflow series', () => {
    for (let i = 0; i < 450; i++) recordPerfSample({ kind: 'request', name: `GET /r${i}`, durationMs: 1, nowMs: T0 });
    const rows = summarizePerf(5, T0).requests;
    expect(rows.length).toBe(401);
    expect(rows.find((row) => row.name === '(other)')?.count).toBe(50);
  });

  it('keeps variants of one page metric apart', () => {
    recordPerfSample({ kind: 'page', name: 'lcp', variant: 'narrow/touch/ios-safari', durationMs: 900, nowMs: T0 });
    recordPerfSample({ kind: 'page', name: 'lcp', variant: 'wide/pointer/desktop', durationMs: 400, nowMs: T0 });
    expect(
      summarizePerf(5, T0)
        .pages.map((row) => row.variant)
        .sort(),
    ).toEqual(['narrow/touch/ios-safari', 'wide/pointer/desktop']);
  });
});
