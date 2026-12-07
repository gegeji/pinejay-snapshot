import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { log } from '../log.js';
import { createTimingScope, runWithTimingScope } from '../runtime-board/request-timing.js';
import { resetSwrCache, swrCache, type CacheEntry, type CacheStore } from './swr-cache.js';

beforeEach(() => resetSwrCache());
afterEach(() => vi.useRealTimers());

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const base = { key: 'k', freshMs: 1_000, usableStaleMs: 10_000 };

describe('swrCache', () => {
  it('reads once, then returns the copy while it is fresh', async () => {
    const read = vi.fn(async () => 'a');
    expect(await swrCache({ ...base, read, now: 0 })).toMatchObject({ status: 'miss', value: 'a' });
    expect(await swrCache({ ...base, read, now: 999 })).toMatchObject({ status: 'fresh', value: 'a', at: 0 });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('returns an expired copy at once and refreshes it once however many callers come', async () => {
    await swrCache({ ...base, read: async () => 'old', now: 0 });
    const next = deferred<string>();
    const read = vi.fn(() => next.promise);
    const results = await Promise.all([
      swrCache({ ...base, read, now: 5_000 }),
      swrCache({ ...base, read, now: 5_001 }),
      swrCache({ ...base, read, now: 5_002 }),
    ]);
    expect(results.map((r) => [r.status, r.value])).toEqual([
      ['stale', 'old'],
      ['stale', 'old'],
      ['stale', 'old'],
    ]);
    expect(read).toHaveBeenCalledTimes(1);
    next.resolve('new');
    await next.promise;
    await vi.waitFor(async () => {
      expect(await swrCache({ ...base, read, now: 5_100 })).toMatchObject({ status: 'fresh', value: 'new', at: 5_000 });
    });
  });

  it('waits for the read when the copy is past the usable stale time', async () => {
    await swrCache({ ...base, read: async () => 'old', now: 0 });
    const result = await swrCache({ ...base, read: async () => 'new', now: 20_000 });
    expect(result).toMatchObject({ status: 'stale', value: 'new', at: 20_000 });
  });

  it('keeps the copy when the read fails, however old, and says so', async () => {
    await swrCache({ ...base, read: async () => 'old', now: 0 });
    const failing = async (): Promise<string> => {
      throw new Error('down');
    };
    expect(await swrCache({ ...base, read: failing, now: 10_000_000 })).toMatchObject({
      status: 'stale-on-error',
      value: 'old',
    });
  });

  it('honours a limit on how old a copy may be kept on error', async () => {
    await swrCache({ ...base, read: async () => 'old', now: 0 });
    const failing = async (): Promise<string> => {
      throw new Error('down');
    };
    await expect(swrCache({ ...base, read: failing, now: 50_000, keepOnErrorMs: 40_000 })).rejects.toThrow('down');
    await expect(swrCache({ ...base, read: failing, now: 50_000, keepOnErrorMs: -1 })).rejects.toThrow('down');
  });

  it('throws the error when there is no copy to keep', async () => {
    await expect(
      swrCache({
        ...base,
        read: async () => {
          throw new Error('down');
        },
        now: 0,
      }),
    ).rejects.toThrow('down');
  });

  it('returns pending at the wait limit when nothing is cached, and stores the late result', async () => {
    vi.useFakeTimers();
    const late = deferred<string>();
    const read = vi.fn(() => late.promise);
    const waiting = swrCache({ ...base, read, now: 0, maxWaitMs: 3_000 });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await waiting).toEqual({ status: 'pending' });
    late.resolve('late');
    await vi.advanceTimersByTimeAsync(0);
    expect(await swrCache({ ...base, read, now: 10 })).toMatchObject({ status: 'fresh', value: 'late' });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('does not wait at all for a usable copy even with a wait limit', async () => {
    await swrCache({ ...base, read: async () => 'old', now: 0 });
    const hang = vi.fn(() => new Promise<string>(() => undefined));
    expect(await swrCache({ ...base, read: hang, now: 5_000, maxWaitMs: 0 })).toMatchObject({
      status: 'stale',
      value: 'old',
    });
  });

  it('returns a copy older than the usable time rather than nothing when the wait limit passes', async () => {
    vi.useFakeTimers();
    await swrCache({ ...base, read: async () => 'old', now: 0 });
    const waiting = swrCache({
      ...base,
      read: () => new Promise<string>(() => undefined),
      now: 50_000,
      maxWaitMs: 100,
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(await waiting).toMatchObject({ status: 'stale-on-error', value: 'old' });
  });

  it('does not retry a failed background refresh until the retry delay has passed', async () => {
    await swrCache({ ...base, read: async () => 'old', now: 0 });
    const read = vi.fn(async (): Promise<string> => {
      throw new Error('down');
    });
    await swrCache({ ...base, read, now: 5_000 });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    await swrCache({ ...base, read, now: 6_000 });
    await swrCache({ ...base, read, now: 40_000 });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  });

  it('logs one warning when a background refresh fails, also after the caller stopped waiting', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    try {
      await swrCache({ ...base, label: 'demo', read: async () => 'old', now: 0 });
      await swrCache({
        ...base,
        label: 'demo',
        read: async () => {
          throw new Error('down');
        },
        now: 5_000,
      });
      await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
      expect(warn).toHaveBeenCalledWith('Background cache refresh failed', { label: 'demo', error: 'down' });

      warn.mockClear();
      const late = deferred<string>();
      const waiting = swrCache({
        ...base,
        key: 'late',
        label: 'late',
        maxWaitMs: 10,
        read: () => late.promise,
        now: 0,
      });
      expect(await waiting).toEqual({ status: 'pending' });
      late.reject(new Error('gave up'));
      await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    } finally {
      warn.mockRestore();
    }
  });

  it('never leaves a failed background refresh as an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await swrCache({ ...base, read: async () => 'old', now: 0 });
      await swrCache({
        ...base,
        read: async () => {
          throw new Error('down');
        },
        now: 5_000,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('uses the persistence adapter for copies and keeps an unwritable store from failing the read', async () => {
    const entry: CacheEntry<string> = { at: 0, value: 'stored' };
    const store: CacheStore<string> = {
      read: vi.fn(async () => entry),
      write: vi.fn(async () => {
        throw new Error('disk full');
      }),
    };
    const read = vi.fn(async () => 'new');
    expect(await swrCache({ key: 'p', freshMs: 100, read, store, now: 50 })).toMatchObject({
      status: 'fresh',
      value: 'stored',
    });
    expect(await swrCache({ key: 'p', freshMs: 100, read, store, now: 500 })).toMatchObject({
      status: 'stale',
      value: 'new',
    });
    expect(store.write).toHaveBeenCalledWith({ at: 500, value: 'new' });
  });

  it('reports each result to the request timing header', async () => {
    const scope = createTimingScope();
    await runWithTimingScope(scope, async () => {
      await swrCache({ ...base, label: 'demo', read: async () => 'a', now: 0 });
      expect(scope.caches.get('demo')).toBe('miss');
      await swrCache({ ...base, label: 'demo-fresh', read: async () => 'a', now: 0 });
      await swrCache({ ...base, label: 'demo-fresh', read: async () => 'a', now: 1 });
      expect(scope.caches.get('demo-fresh')).toBe('fresh');
      await swrCache({ ...base, label: 'demo-stale', read: async () => 'a', now: 0 });
      await swrCache({ ...base, label: 'demo-stale', read: async () => 'b', now: 5_000 });
      expect(scope.caches.get('demo-stale')).toBe('stale');
    });
    vi.useFakeTimers();
    const pending = runWithTimingScope(scope, () =>
      swrCache({
        ...base,
        key: 'slow',
        label: 'demo-slow',
        read: () => new Promise<string>(() => undefined),
        maxWaitMs: 10,
      }),
    );
    await vi.advanceTimersByTimeAsync(10);
    await pending;
    expect(scope.caches.get('demo-slow')).toBe('pending');
  });
});
