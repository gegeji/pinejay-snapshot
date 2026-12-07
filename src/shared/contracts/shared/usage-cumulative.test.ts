import { describe, expect, it } from 'vitest';

import {
  diffUsageSnapshots,
  dominantDeltaModel,
  isEmptySnapshot,
  snapshotFromUsageJson,
  type UsageCounters,
  type UsageSnapshot,
} from './usage-cumulative.js';

function c(
  input: number,
  cacheRead: number,
  cacheWrite: number,
  output: number,
  costUsd: number | null,
): UsageCounters {
  return { input, cacheRead, cacheWrite, output, costUsd };
}

function sum(list: UsageCounters[]): UsageCounters {
  return list.reduce(
    (a, b) =>
      c(
        a.input + b.input,
        a.cacheRead + b.cacheRead,
        a.cacheWrite + b.cacheWrite,
        a.output + b.output,
        (a.costUsd ?? 0) + (b.costUsd ?? 0),
      ),
    c(0, 0, 0, 0, 0),
  );
}

function split(models: Record<string, UsageCounters>): UsageSnapshot {
  return { models, total: sum(Object.values(models)) };
}

describe('diffUsageSnapshots', () => {
  it('turns three cumulative snapshots of one session into three per-turn deltas', () => {
    const s1 = split({ opus: c(10, 1000, 200, 50, 0.5) });
    const s2 = split({ opus: c(15, 2500, 300, 90, 0.8) });
    const s3 = split({ opus: c(18, 4500, 300, 100, 1.1) });

    const d1 = diffUsageSnapshots(null, s1);
    const d2 = diffUsageSnapshots(s1, s2);
    const d3 = diffUsageSnapshots(s2, s3);

    expect(d1.reset).toBe(true);
    expect(d1.total).toEqual(c(10, 1000, 200, 50, 0.5));
    expect(d2.reset).toBe(false);
    expect(d2.total.input).toBe(5);
    expect(d2.total.cacheRead).toBe(1500);
    expect(d2.total.cacheWrite).toBe(100);
    expect(d2.total.output).toBe(40);
    expect(d2.total.costUsd).toBeCloseTo(0.3, 12);
    expect(d3.total.cacheWrite).toBe(0);
    expect(d3.total.costUsd).toBeCloseTo(0.3, 12);
    const added = sum([d1.total, d2.total, d3.total]);
    expect(added.cacheRead).toBe(4500);
    expect(added.costUsd).toBeCloseTo(1.1, 12);
  });

  it('treats a resumed session continuing from saved totals as growth, not a new turn total', () => {
    const before = split({ opus: c(100, 50_000, 4000, 900, 3.0) });
    const resumed = split({ opus: c(104, 52_000, 4100, 950, 3.1) });
    const d = diffUsageSnapshots(before, resumed);
    expect(d.reset).toBe(false);
    expect(d.total.cacheRead).toBe(2000);
    expect(d.total.costUsd).toBeCloseTo(0.1, 12);
  });

  it('takes the snapshot as-is after /clear or compaction lowers a counter', () => {
    const before = split({ opus: c(100, 50_000, 4000, 900, 3.0) });
    const cleared = split({ opus: c(5, 800, 900, 30, 0.07) });
    const d = diffUsageSnapshots(before, cleared);
    expect(d.reset).toBe(true);
    expect(d.total).toEqual(c(5, 800, 900, 30, 0.07));
  });

  it('treats a lower cost alone as a reset', () => {
    const before = split({ opus: c(10, 100, 10, 10, 1.0) });
    const after = split({ opus: c(10, 100, 10, 10, 0.5) });
    expect(diffUsageSnapshots(before, after).reset).toBe(true);
  });

  it('yields a zero delta for a repeated snapshot', () => {
    const s = split({ opus: c(10, 100, 10, 10, 0.4) });
    const d = diffUsageSnapshots(s, { models: { opus: { ...s.models.opus } }, total: { ...s.total } });
    expect(d.zero).toBe(true);
    expect(d.models).toEqual({});
  });

  it('differences each model separately (opus plus a haiku side call)', () => {
    const s1 = split({ opus: c(10, 1000, 100, 40, 0.5), haiku: c(200, 0, 0, 20, 0.001) });
    const s2 = split({ opus: c(12, 3000, 100, 80, 0.9), haiku: c(200, 0, 0, 20, 0.001) });
    const d = diffUsageSnapshots(s1, s2);
    expect(Object.keys(d.models)).toEqual(['opus']);
    expect(d.models.opus.cacheRead).toBe(2000);
    expect(d.total.cacheRead).toBe(2000);
    expect(d.total.costUsd).toBeCloseTo(0.4, 12);
    expect(dominantDeltaModel(d.models)).toBe('opus');
  });

  it('counts a model first seen in this turn in full', () => {
    const s1 = split({ opus: c(10, 1000, 100, 40, 0.5) });
    const s2 = split({ opus: c(12, 1000, 100, 50, 0.6), haiku: c(300, 0, 0, 10, 0.002) });
    const d = diffUsageSnapshots(s1, s2);
    expect(d.models.haiku).toEqual(c(300, 0, 0, 10, 0.002));
    expect(d.total.input).toBe(302);
  });

  it('treats a model that disappears as a reset', () => {
    const s1 = split({ opus: c(10, 1000, 100, 40, 0.5), haiku: c(1, 0, 0, 1, 0.001) });
    const s2 = split({ opus: c(12, 1100, 100, 50, 0.6) });
    expect(diffUsageSnapshots(s1, s2).reset).toBe(true);
  });

  it('never produces negative values from a crash result with zeroed totals', () => {
    const before = split({ opus: c(10, 1000, 100, 40, 0.5) });
    const crashed = split({ opus: c(0, 0, 0, 0, 0) });
    const d = diffUsageSnapshots(before, crashed);
    expect(d.reset).toBe(true);
    expect(d.zero).toBe(true);
    for (const value of [d.total.input, d.total.cacheRead, d.total.cacheWrite, d.total.output, d.total.costUsd ?? 0]) {
      expect(value).toBeGreaterThanOrEqual(0);
    }
  });

  it('does not use an all-zero snapshot as a baseline', () => {
    const zero = split({ opus: c(0, 0, 0, 0, 0) });
    const next = split({ opus: c(10, 1000, 100, 40, 0.5) });
    expect(isEmptySnapshot(zero)).toBe(true);
    const d = diffUsageSnapshots(zero, next);
    expect(d.reset).toBe(true);
    expect(d.total).toEqual(c(10, 1000, 100, 40, 0.5));
  });

  it('without a model split takes per-turn tokens as reported and subtracts only the cost', () => {
    const s1: UsageSnapshot = { models: {}, total: c(10, 500, 20, 30, 0.2) };
    const s2: UsageSnapshot = { models: {}, total: c(8, 700, 0, 25, 0.35) };
    const d = diffUsageSnapshots(s1, s2);
    expect(d.reset).toBe(false);
    expect(d.total.cacheRead).toBe(700);
    expect(d.total.costUsd).toBeCloseTo(0.15, 12);
    const lower: UsageSnapshot = { models: {}, total: c(8, 700, 0, 25, 0.1) };
    expect(diffUsageSnapshots(s2, lower).reset).toBe(true);
  });

  it('crosses from split-less to split snapshots without a reset: cost from the total, tokens net of recorded turns', () => {
    const legacy: UsageSnapshot = { models: {}, total: c(10, 500, 20, 30, 0.2) };
    const next = split({ opus: c(10, 1000, 100, 40, 0.5) });
    const d = diffUsageSnapshots(legacy, next, {
      split: null,
      tokensSinceSplit: { input: 10, cacheRead: 500, cacheWrite: 20, output: 30 },
    });
    expect(d.reset).toBe(false);
    expect(d.total.costUsd).toBeCloseTo(0.3, 12);
    expect(d.total).toMatchObject({ input: 0, cacheRead: 500, cacheWrite: 80, output: 10 });
    expect(d.models.opus.costUsd).toBeCloseTo(0.3, 12);
  });

  it('compares tokens with the last split snapshot across a split-less one in between', () => {
    const s1 = split({ opus: c(10, 1000, 100, 10, 0.3) });
    const between: UsageSnapshot = { models: {}, total: c(5, 100, 0, 3, 0.35) };
    const s3 = split({ opus: c(20, 2000, 200, 20, 0.6) });
    const d = diffUsageSnapshots(between, s3, {
      split: s1,
      tokensSinceSplit: { input: 5, cacheRead: 100, cacheWrite: 0, output: 3 },
    });
    expect(d.reset).toBe(false);
    expect(d.total.costUsd).toBeCloseTo(0.25, 12);
    expect(d.total).toMatchObject({ input: 5, cacheRead: 900, cacheWrite: 100, output: 7 });
    expect(d.models.opus.costUsd).toBeCloseTo(0.25, 12);
  });

  it('keeps an unknown cost unknown', () => {
    const s1 = split({ opus: c(10, 100, 10, 10, null) });
    const s2 = split({ opus: c(20, 200, 10, 20, null) });
    s1.total.costUsd = null;
    s2.total.costUsd = null;
    expect(diffUsageSnapshots(s1, s2).total.costUsd).toBeNull();
  });
});

describe('snapshotFromUsageJson', () => {
  const modelUsage = {
    'claude-opus-4-8': {
      inputTokens: 10,
      cacheReadInputTokens: 1000,
      cacheCreationInputTokens: 200,
      outputTokens: 50,
      costUSD: 0.5,
    },
    'claude-haiku-4-5': { contextWindow: 200_000 },
  };

  it('reads a container snapshot (top level) with its per-model split', () => {
    const raw = JSON.stringify({
      provider: 'claude',
      costUsd: 0.5,
      breakdown: [
        { key: 'input_tokens', label: 'Input', value: 10 },
        { key: 'cache_read_input_tokens', label: 'Cache read', value: 1000 },
        { key: 'cache_creation_input_tokens', label: 'Cache write', value: 200 },
        { key: 'output_tokens', label: 'Output', value: 50 },
      ],
      rawUsage: { modelUsage },
    });
    const s = snapshotFromUsageJson(raw);
    expect(Object.keys(s?.models ?? {})).toEqual(['claude-opus-4-8']);
    expect(s?.total).toEqual(c(10, 1000, 200, 50, 0.5));
  });

  it('reads the snapshot of a delta row from cumulativeSnapshot, not its per-turn top level', () => {
    const raw = JSON.stringify({
      costUsd: 0.1,
      breakdown: [{ key: 'input_tokens', label: 'Input', value: 1 }],
      cumulativeSnapshot: {
        costUsd: 0.5,
        breakdown: [
          { key: 'input_tokens', label: 'Input', value: 10 },
          { key: 'output_tokens', label: 'Output', value: 50 },
        ],
      },
      rawUsage: { modelUsage },
    });
    const s = snapshotFromUsageJson(raw);
    expect(s?.total.input).toBe(10);
    expect(s?.total.costUsd).toBe(0.5);
  });

  it('returns null for unreadable or empty envelopes', () => {
    expect(snapshotFromUsageJson(null)).toBeNull();
    expect(snapshotFromUsageJson('{not json')).toBeNull();
    expect(snapshotFromUsageJson('{"provider":"claude"}')).toBeNull();
  });
});
