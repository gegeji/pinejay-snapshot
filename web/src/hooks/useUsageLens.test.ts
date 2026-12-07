import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

import {
  shanghaiDate,
  usageWindow,
  enumerateBuckets,
  isPreCollectionBucket,
  USAGE_COLLECTION_START,
  useUsageLens,
} from './useUsageLens';

afterEach(() => vi.restoreAllMocks());

const NOW = Date.parse('2026-07-03T04:00:00.000Z');

describe('shanghaiDate', () => {
  it('rolls a 23:00Z instant into the next Shanghai calendar day', () => {
    expect(shanghaiDate(Date.parse('2026-07-02T15:00:00Z'))).toBe('2026-07-02');
    expect(shanghaiDate(Date.parse('2026-07-02T23:00:00Z'))).toBe('2026-07-03');
  });
});

describe('usageWindow', () => {
  it('day → 30 local days ending today', () => {
    const w = usageWindow('day', NOW);
    expect(w.to).toBe('2026-07-03');
    expect(w.from).toBe('2026-06-04');
    expect(enumerateBuckets('day', w.from, w.to)).toHaveLength(30);
  });

  it('month → 12 local months, first bucket = first-of-month 11 months back', () => {
    const w = usageWindow('month', NOW);
    expect(w.to).toBe('2026-07-03');
    expect(w.from).toBe('2025-08-01');
    expect(enumerateBuckets('month', w.from, w.to)).toEqual([
      '2025-08',
      '2025-09',
      '2025-10',
      '2025-11',
      '2025-12',
      '2026-01',
      '2026-02',
      '2026-03',
      '2026-04',
      '2026-05',
      '2026-06',
      '2026-07',
    ]);
  });
});

describe('enumerateBuckets', () => {
  it('is inclusive on both day endpoints and crosses the month edge', () => {
    expect(enumerateBuckets('day', '2026-06-29', '2026-07-01')).toEqual(['2026-06-29', '2026-06-30', '2026-07-01']);
  });

  it('collapses to inclusive month labels', () => {
    expect(enumerateBuckets('month', '2026-06-01', '2026-08-15')).toEqual(['2026-06', '2026-07', '2026-08']);
  });
});

describe('isPreCollectionBucket', () => {
  it('marks day buckets strictly before the collection start', () => {
    expect(USAGE_COLLECTION_START).toBe('2026-06-30');
    expect(isPreCollectionBucket('2026-06-29')).toBe(true);
    expect(isPreCollectionBucket('2026-06-30')).toBe(false);
    expect(isPreCollectionBucket('2026-07-05')).toBe(false);
  });

  it('marks a month bucket pre-collection only if its LAST day is still before start', () => {
    expect(isPreCollectionBucket('2026-06')).toBe(false);
    expect(isPreCollectionBucket('2026-05')).toBe(true);
  });
});

describe('useUsageLens', () => {
  it('settles to exactly one summary+series fetch instead of looping forever', async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      const url = String(input);
      const body = url.includes('/usage/series') ? [] : { today: {}, last7d: {}, thisMonth: {}, allTime: {} };
      return { ok: true, status: 200, json: async () => body } as Response;
    }) as unknown as typeof fetch;

    const { result } = renderHook(() => useUsageLens());
    await waitFor(() => expect(result.current.loading).toBe(false));

    const countAfterFirstSettle = calls.length;
    expect(countAfterFirstSettle).toBe(2);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls.length).toBe(countAfterFirstSettle);
  });
});

describe('useUsageLens structured failures', () => {
  it.each(['network', 'json', 'http', 'shape'])(
    'gives series %s failures their own operation and retains last-good data',
    async (mode) => {
      const { act } = await import('@testing-library/react');
      const summary = { today: {}, last7d: {}, thisMonth: {}, allTime: {} };
      const series = [{ bucket: '2026-07-03', key: 'Original model' }];
      let failed = false;
      globalThis.fetch = vi.fn(async (input) => {
        if (String(input).includes('/summary')) return { ok: true, status: 200, json: async () => summary } as Response;
        if (failed && mode === 'network') throw new Error('private network diagnostic');
        return {
          ok: !(failed && mode === 'http'),
          status: failed ? 500 : 200,
          json: async () => {
            if (failed && mode === 'json') throw new SyntaxError('private parse diagnostic');
            return failed && mode === 'shape' ? null : series;
          },
        } as Response;
      });
      const { result } = renderHook(() => useUsageLens(NOW));
      await waitFor(() => expect(result.current.loading).toBe(false));
      failed = true;
      await act(() => result.current.refresh());
      expect(result.current.error?.code).toBe('usage_series_read_failed');
      expect(result.current.summary).toBe(summary);
      expect(result.current.series).toBe(series);
      expect(JSON.stringify(result.current.error)).not.toContain('private');
    },
  );
  it('retains the exact producer query failure from the HTTP wire', async () => {
    const { productFailure } = await import('../../../src/shared/i18n/product-errors');
    const failure = productFailure('usage_range_invalid', {});
    globalThis.fetch = vi.fn(async (input) =>
      String(input).includes('/summary')
        ? ({
            ok: true,
            status: 200,
            json: async () => ({ today: {}, last7d: {}, thisMonth: {}, allTime: {} }),
          } as Response)
        : ({
            ok: false,
            status: 400,
            json: async () => ({ error: 'private legacy', errorCode: failure.code, errorMessage: failure.message }),
          } as Response),
    );
    const { result } = renderHook(() => useUsageLens(NOW));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toEqual(failure);
  });
});
