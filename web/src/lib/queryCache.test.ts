import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

import { memorySnapshotBackend } from '../test/memorySnapshotBackend';
import { ApiFetchError } from './apiFetch';
import {
  __resetQueryCacheForTest,
  markQueryStale,
  peekQuery,
  requestFreshQuery,
  useQueries,
  useQuery,
} from './queryCache';
import { __setSnapshotBackendForTest, setSnapshotOwner, writeSnapshot } from './snapshotStorage';

afterEach(() => {
  __resetQueryCacheForTest();
  __setSnapshotBackendForTest(undefined);
  Reflect.deleteProperty(document, 'visibilityState');
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('shared read layer', () => {
  it('sends one request for the same key read by several components at once', async () => {
    const fetcher = vi.fn(async () => ({ n: 1 }));
    const a = renderHook(() => useQuery('/k', fetcher));
    const b = renderHook(() => useQuery('/k', fetcher));
    await waitFor(() => expect(a.result.current.data).toEqual({ n: 1 }));
    await waitFor(() => expect(b.result.current.data).toEqual({ n: 1 }));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('reports loading, then idle with the time the data was obtained', async () => {
    const gate = deferred<string>();
    const { result } = renderHook(() => useQuery('/k', () => gate.promise));
    expect(result.current.status).toBe('loading');
    const before = Date.now();
    await act(async () => gate.resolve('x'));
    expect(result.current.status).toBe('idle');
    expect(result.current.data).toBe('x');
    expect(result.current.dataAt).toBeGreaterThanOrEqual(before);
    expect(result.current.fromSnapshot).toBe(false);
  });

  it('keeps the old data and reports the error kind when a refresh fails', async () => {
    let fail = false;
    const { result } = renderHook(() =>
      useQuery('/k', async () => {
        if (fail) throw new ApiFetchError('timeout', 'slow');
        return 'good';
      }),
    );
    await waitFor(() => expect(result.current.data).toBe('good'));
    fail = true;
    await act(async () => result.current.refresh());
    expect(result.current.data).toBe('good');
    expect(result.current.status).toBe('error');
    expect(result.current.error).toBeInstanceOf(ApiFetchError);
    expect((result.current.error as ApiFetchError).kind).toBe('timeout');
    fail = false;
    await act(async () => result.current.refresh());
    expect(result.current.error).toBeNull();
    expect(result.current.status).toBe('idle');
  });

  it('shows refreshing over existing data while a refresh runs', async () => {
    let gate = deferred<string>();
    const { result } = renderHook(() => useQuery('/k', () => gate.promise));
    await act(async () => gate.resolve('one'));
    gate = deferred<string>();
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.refresh();
    });
    expect(result.current.status).toBe('refreshing');
    expect(result.current.data).toBe('one');
    await act(async () => {
      gate.resolve('two');
      await pending;
    });
    expect(result.current.data).toBe('two');
  });

  it('marks data stale and reads again; the next success clears the mark', async () => {
    let n = 0;
    const { result } = renderHook(() => useQuery('/k', async () => ++n));
    await waitFor(() => expect(result.current.data).toBe(1));
    await act(async () => markQueryStale('/k'));
    await waitFor(() => expect(result.current.data).toBe(2));
    expect(result.current.stale).toBe(false);
  });

  it('notifies subscribers, and drops the entry when the last one leaves', async () => {
    const { result, unmount } = renderHook(() => useQuery('/k', async () => 'v'));
    await waitFor(() => expect(result.current.data).toBe('v'));
    expect(peekQuery('/k')?.data).toBe('v');
    unmount();
    expect(peekQuery('/k')).toBeNull();
  });

  it('reads one more time when a fresh-read signal arrives during a read', async () => {
    const { requestFreshQuery } = await import('./queryCache');
    const gates = [deferred<number>(), deferred<number>()];
    let calls = 0;
    const { result } = renderHook(() => useQuery('/k', () => gates[calls++].promise));
    await waitFor(() => expect(calls).toBe(1));
    void requestFreshQuery('/k');
    void requestFreshQuery('/k');
    await act(async () => gates[0].resolve(1));
    await waitFor(() => expect(calls).toBe(2));
    await act(async () => gates[1].resolve(2));
    expect(result.current.data).toBe(2);
    expect(calls).toBe(2);
  });

  it('polls on one shared timer and not while the page is hidden', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => 1);
    renderHook(() => useQuery('/k', fetcher, { pollMs: 1000 }));
    renderHook(() => useQuery('/k', fetcher, { pollMs: 5000 }));
    await act(async () => vi.advanceTimersByTimeAsync(10));
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(fetcher).toHaveBeenCalledTimes(4);
    act(() => setVisibility('hidden'));
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(fetcher).toHaveBeenCalledTimes(4);
    act(() => setVisibility('visible'));
    await act(async () => vi.advanceTimersByTimeAsync(10));
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it('reads several keys and follows a changing key list', async () => {
    const fetcher = vi.fn(async (key: string) => key.toUpperCase());
    const { result, rerender } = renderHook(({ keys }) => useQueries(keys, fetcher), {
      initialProps: { keys: ['/a', '/b'] },
    });
    await waitFor(() => expect(result.current.states.map((s) => s.data)).toEqual(['/A', '/B']));
    rerender({ keys: ['/a', '/b', '/c'] });
    await waitFor(() => expect(result.current.states.map((s) => s.data)).toEqual(['/A', '/B', '/C']));
    expect(fetcher.mock.calls.filter(([key]) => key === '/c')).toHaveLength(1);
  });

  it('reads nothing when disabled', async () => {
    const fetcher = vi.fn(async () => 1);
    const { result } = renderHook(() => useQuery('/k', fetcher, { enabled: false }));
    expect(result.current.status).toBe('idle');
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('signals with several subscribers', () => {
  it('reads once, not once per subscriber, when the network returns', async () => {
    let calls = 0;
    const fetcher = async () => ++calls;
    const a = renderHook(() => useQuery('/k', fetcher));
    const b = renderHook(() => useQuery('/k', fetcher));
    const c = renderHook(() => useQuery('/k', fetcher));
    await waitFor(() => expect(a.result.current.data).toBe(1));
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => expect(a.result.current.data).toBe(2));
    await act(async () => {});
    expect(calls).toBe(2);
    expect(b.result.current.data).toBe(2);
    expect(c.result.current.data).toBe(2);
  });

  it('reads once when several subscribers each report the same push while idle', async () => {
    let calls = 0;
    const fetcher = async () => ++calls;
    const a = renderHook(() => useQuery('/k', fetcher));
    renderHook(() => useQuery('/k', fetcher));
    await waitFor(() => expect(a.result.current.data).toBe(1));
    await act(async () => {
      void requestFreshQuery('/k');
      void requestFreshQuery('/k');
      void requestFreshQuery('/k');
    });
    await waitFor(() => expect(a.result.current.data).toBe(2));
    await act(async () => {});
    expect(calls).toBe(2);
  });

  it('adds exactly one read when signals arrive while a read is running', async () => {
    const gates = [deferred<number>(), deferred<number>(), deferred<number>()];
    let calls = 0;
    renderHook(() => useQuery('/k', () => gates[calls++].promise));
    renderHook(() => useQuery('/k', () => gates[calls++].promise));
    await waitFor(() => expect(calls).toBe(1));
    await act(async () => {
      void requestFreshQuery('/k');
      void requestFreshQuery('/k');
    });
    await act(async () => gates[0].resolve(1));
    await waitFor(() => expect(calls).toBe(2));
    await act(async () => gates[1].resolve(2));
    await act(async () => {});
    expect(calls).toBe(2);
  });

  it('a late answer of a dropped read never replaces the newer result', async () => {
    const old = deferred<string>();
    const fresh = deferred<string>();
    const first = renderHook(() => useQuery('/k', () => old.promise));
    await waitFor(() => expect(peekQuery('/k')?.status).toBe('loading'));
    first.unmount();
    const second = renderHook(() => useQuery('/k', () => fresh.promise));
    await act(async () => fresh.resolve('new'));
    await act(async () => old.resolve('old'));
    expect(second.result.current.data).toBe('new');
  });
});

describe('first read and snapshot confirmation', () => {
  it('sends one first read on a page that stays hidden and no timer reads', async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    const fetcher = vi.fn(async () => 'v');
    renderHook(() => useQuery('/k', fetcher, { pollMs: 1000 }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('reads once when first shown if the data is an unconfirmed snapshot, also without refetchOnShow', async () => {
    const backend = memorySnapshotBackend();
    __setSnapshotBackendForTest(backend);
    await setSnapshotOwner('passkey:alice');
    await writeSnapshot('/k', 1, { v: 'old' });
    __setSnapshotBackendForTest(backend);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    let fail = true;
    const fetcher = vi.fn(async () => {
      if (fail) throw new Error('offline');
      return { v: 'new' };
    });
    const { result } = renderHook(() => useQuery('/k', fetcher, { persist: { version: 1 }, refetchOnShow: false }));
    await waitFor(() => expect(result.current.fromSnapshot).toBe(true));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    fail = false;
    act(() => setVisibility('visible'));
    await waitFor(() => expect(result.current.data).toEqual({ v: 'new' }));
    expect(fetcher).toHaveBeenCalledTimes(2);
    act(() => setVisibility('hidden'));
    act(() => setVisibility('visible'));
    await act(async () => {});
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe('storing results', () => {
  it('stores twice only when at least 30 seconds lie between two results', async () => {
    const backend = memorySnapshotBackend();
    __setSnapshotBackendForTest(backend);
    await setSnapshotOwner('passkey:alice');
    const put = vi.spyOn(backend, 'putIfOwner');
    let n = 0;
    const { result } = renderHook(() => useQuery('/k', async () => ({ n: ++n }), { persist: { version: 1 } }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    await act(async () => result.current.refresh());
    await act(async () => result.current.refresh());
    expect(result.current.data).toEqual({ n: 3 });
    expect(put).toHaveBeenCalledTimes(1);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 30_000);
    await act(async () => result.current.refresh());
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    clock.mockRestore();
  });
});

describe('cold start from the phone snapshot', () => {
  let backend: ReturnType<typeof memorySnapshotBackend>;
  beforeEach(() => {
    backend = memorySnapshotBackend();
    __setSnapshotBackendForTest(backend);
  });

  it('shows the stored result with its save time before the read answers, then replaces it', async () => {
    await setSnapshotOwner('passkey:alice');
    await writeSnapshot('/k', 1, { v: 'old' }, Date.now() - 6 * 60_000);
    __setSnapshotBackendForTest(backend);

    const gate = deferred<{ v: string }>();
    const { result } = renderHook(() => useQuery('/k', () => gate.promise, { persist: { version: 1 } }));
    await waitFor(() => expect(result.current.data).toEqual({ v: 'old' }));
    expect(result.current.fromSnapshot).toBe(true);
    expect(result.current.status).toBe('refreshing');
    expect(Date.now() - (result.current.dataAt ?? 0)).toBeGreaterThanOrEqual(6 * 60_000);

    await act(async () => gate.resolve({ v: 'new' }));
    expect(result.current.data).toEqual({ v: 'new' });
    expect(result.current.fromSnapshot).toBe(false);
    expect(Date.now() - (result.current.dataAt ?? 0)).toBeLessThan(5000);
  });

  it('ignores the stored result when the read answers first', async () => {
    await setSnapshotOwner('passkey:alice');
    await writeSnapshot('/k', 1, { v: 'old' });
    __setSnapshotBackendForTest(backend);
    const { result } = renderHook(() => useQuery('/k', async () => ({ v: 'new' }), { persist: { version: 1 } }));
    await waitFor(() => expect(result.current.data).toEqual({ v: 'new' }));
    await act(async () => {});
    expect(result.current.data).toEqual({ v: 'new' });
    expect(result.current.fromSnapshot).toBe(false);
  });

  it('does not show a stored result that fails the shape check', async () => {
    await setSnapshotOwner('passkey:alice');
    await writeSnapshot('/k', 1, { wrong: true });
    __setSnapshotBackendForTest(backend);
    const gate = deferred<{ v: string }>();
    const { result } = renderHook(() =>
      useQuery('/k', () => gate.promise, {
        persist: { version: 1, revive: (s) => ((s as { v?: string }).v ? (s as { v: string }) : null) },
      }),
    );
    await act(async () => {});
    expect(result.current.data).toBeNull();
  });

  it('shows nothing from another owner and nothing after logout', async () => {
    await setSnapshotOwner('passkey:alice');
    await writeSnapshot('/k', 1, { v: 'alice' });
    await setSnapshotOwner('passkey:bob');
    const gate = deferred<{ v: string }>();
    const { result } = renderHook(() => useQuery('/k', () => gate.promise, { persist: { version: 1 } }));
    await act(async () => {});
    expect(result.current.data).toBeNull();
  });

  it('drops snapshot data on screen when the owner is cleared', async () => {
    const { clearSnapshots } = await import('./snapshotStorage');
    await setSnapshotOwner('passkey:alice');
    await writeSnapshot('/k', 1, { v: 'alice' });
    __setSnapshotBackendForTest(backend);
    const gate = deferred<{ v: string }>();
    const { result } = renderHook(() => useQuery('/k', () => gate.promise, { persist: { version: 1 } }));
    await waitFor(() => expect(result.current.data).toEqual({ v: 'alice' }));
    await act(async () => clearSnapshots());
    expect(result.current.data).toBeNull();
  });

  it('stores successful results for the next start, and not failures', async () => {
    await setSnapshotOwner('passkey:alice');
    const { result } = renderHook(() => useQuery('/k', async () => ({ v: 1 }), { persist: { version: 1 } }));
    await waitFor(() => expect(result.current.data).toEqual({ v: 1 }));
    await waitFor(() => expect([...backend.records.values()].some((r) => r.json === '{"v":1}')).toBe(true));
    __resetQueryCacheForTest();
    const failing = renderHook(() =>
      useQuery('/other', async () => Promise.reject(new Error('no')), { persist: { version: 1 } }),
    );
    await waitFor(() => expect(failing.result.current.status).toBe('error'));
    expect([...backend.records.keys()].some((id) => id.includes('/other'))).toBe(false);
  });

  it('works with IndexedDB unavailable', async () => {
    __setSnapshotBackendForTest(null);
    await setSnapshotOwner('passkey:alice');
    const { result } = renderHook(() => useQuery('/k', async () => 'ok', { persist: { version: 1 } }));
    await waitFor(() => expect(result.current.data).toBe('ok'));
  });
});
