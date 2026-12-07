import dns from 'node:dns/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_CAP_MS, _resetNetworkCacheForTest, backoffWait, isNetworkAvailable, nextDelayMs } from './backoff.js';

describe('nextDelayMs', () => {
  it('grows exponentially from baseMs for low attempt counts', () => {
    const a1 = nextDelayMs(1, { baseMs: 1000, jitterRatio: 0 });
    const a2 = nextDelayMs(2, { baseMs: 1000, jitterRatio: 0 });
    const a3 = nextDelayMs(3, { baseMs: 1000, jitterRatio: 0 });
    const a4 = nextDelayMs(4, { baseMs: 1000, jitterRatio: 0 });
    expect(a1).toBe(1000);
    expect(a2).toBe(2000);
    expect(a3).toBe(4000);
    expect(a4).toBe(8000);
  });

  it('caps the schedule at capMs even for huge attempt counts', () => {
    const cap = DEFAULT_CAP_MS;
    const delay = nextDelayMs(1000, { baseMs: 1000, jitterRatio: 0 });
    expect(delay).toBe(cap);

    const jittered = nextDelayMs(999, { baseMs: 1000 });
    expect(jittered).toBeGreaterThanOrEqual(Math.floor(cap * 0.8));
    expect(jittered).toBeLessThanOrEqual(Math.floor(cap * 1.2));
    expect(Number.isFinite(jittered)).toBe(true);
  });

  it('honours a custom capMs', () => {
    const cap = 30 * 60 * 1000;
    const delay = nextDelayMs(99, { baseMs: 1000, capMs: cap, jitterRatio: 0 });
    expect(delay).toBe(cap);
  });

  it('keeps jitter inside ±jitterRatio of the base value', () => {
    const samples = Array.from({ length: 100 }, () => nextDelayMs(1, { baseMs: 10000, jitterRatio: 0.2 }));
    for (const v of samples) {
      expect(v).toBeGreaterThanOrEqual(8000);
      expect(v).toBeLessThanOrEqual(12000);
    }
  });

  it('treats attempt <= 0 as the first attempt', () => {
    expect(nextDelayMs(0, { baseMs: 1000, jitterRatio: 0 })).toBe(1000);
    expect(nextDelayMs(-5, { baseMs: 1000, jitterRatio: 0 })).toBe(1000);
  });
});

describe('isNetworkAvailable', () => {
  beforeEach(() => {
    _resetNetworkCacheForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    _resetNetworkCacheForTest();
  });

  it('returns true when DNS lookup resolves and caches the answer', async () => {
    const lookup = vi.spyOn(dns, 'lookup').mockResolvedValue({ address: '1.1.1.1', family: 4 } as never);
    expect(await isNetworkAvailable()).toBe(true);
    expect(await isNetworkAvailable()).toBe(true);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('returns false when DNS lookup fails and caches the answer', async () => {
    const lookup = vi.spyOn(dns, 'lookup').mockRejectedValue(new Error('ENOTFOUND'));
    expect(await isNetworkAvailable()).toBe(false);
    expect(await isNetworkAvailable()).toBe(false);
    expect(lookup).toHaveBeenCalledTimes(1);
  });
});

describe('backoffWait', () => {
  it('resolves after roughly the computed delay', async () => {
    vi.useFakeTimers();
    try {
      let resolved = false;
      const promise = backoffWait(1, { baseMs: 100, jitterRatio: 0 }).then(() => {
        resolved = true;
      });
      expect(resolved).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      await promise;
      expect(resolved).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
