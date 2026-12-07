import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';
import { renderHook, waitFor, act, configure } from '@testing-library/react';

import { useSnapshotV2, __resetSnapshotStoresForTest } from './useSnapshotV2';
import { useEntityNames } from './useEntityNames';

const signal = vi.hoisted(() => ({ handlers: new Set<() => void>() }));
vi.mock('./useRealtimeSignal.js', async () => {
  const { useEffect } = await import('react');
  return {
    useRealtimeSignal: (_endpoint: string, _types: readonly string[], onEvent: () => void) => {
      useEffect(() => {
        signal.handlers.add(onEvent);
        return () => void signal.handlers.delete(onEvent);
      }, [onEvent]);
    },
  };
});

beforeAll(() => {
  configure({ asyncUtilTimeout: 5000 });
});

afterEach(() => {
  __resetSnapshotStoresForTest();
  vi.restoreAllMocks();
  vi.useRealTimers();
  Reflect.deleteProperty(document, 'visibilityState');
});

function setDocumentVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  document.dispatchEvent(new Event('visibilitychange'));
}

function snapshotBody() {
  return {
    schemaVersion: 2,
    view: 'shell',
    generatedAt: '2026-07-26T00:00:00.000Z',
    entities: { agentGroups: [], sessions: [] },
    taskLabels: { 'task-morning-digest-0001': 'Morning digest' },
    summary: {},
  };
}

function installFetch(): string[] {
  const urls: string[] = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return { ok: true, status: 200, json: async () => snapshotBody() } as Response;
  }) as unknown as typeof fetch;
  return urls;
}

describe('useSnapshotV2 shared poller', () => {
  it('reads the shell view, and task names come from its labels', async () => {
    const urls = installFetch();
    const names = renderHook(() => useEntityNames());
    await waitFor(() => expect(names.result.current.taskName('task-morning-digest-0001')).toBe('Morning digest'));
    expect(urls).toEqual(['/api/runtime-board/snapshot?view=shell']);
    expect(names.result.current.taskName('task-unknown-0000000000002')).toBe('task-unk…0002');
  });

  it('three concurrent callers issue one request, not three', async () => {
    const urls = installFetch();

    const a = renderHook(() => useSnapshotV2());
    const b = renderHook(() => useSnapshotV2());
    const c = renderHook(() => useSnapshotV2());

    await waitFor(() => expect(a.result.current.data).not.toBeNull());
    expect(b.result.current.data).not.toBeNull();
    expect(c.result.current.data).not.toBeNull();
    expect(urls).toHaveLength(1);
  });

  it('a late subscriber adopts the data already fetched instead of waiting', async () => {
    installFetch();
    const first = renderHook(() => useSnapshotV2());
    await waitFor(() => expect(first.result.current.data).not.toBeNull());

    const late = renderHook(() => useSnapshotV2());
    await waitFor(() => expect(late.result.current.data).not.toBeNull());
    expect(late.result.current.loading).toBe(false);
  });

  it('polls at the fastest rate any subscriber asked for', async () => {
    vi.useFakeTimers();
    const urls = installFetch();

    renderHook(() => useSnapshotV2({ pollMs: 10_000 }));
    renderHook(() => useSnapshotV2({ pollMs: 1_000 }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const afterMount = urls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(urls.length).toBeGreaterThanOrEqual(afterMount + 3);
  });

  it('does not poll when every subscriber passed pollMs 0', async () => {
    vi.useFakeTimers();
    const urls = installFetch();

    renderHook(() => useSnapshotV2({ pollMs: 0 }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const afterMount = urls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(urls.length).toBe(afterMount);
  });

  it('stops polling once the last subscriber unmounts', async () => {
    vi.useFakeTimers();
    const urls = installFetch();

    const only = renderHook(() => useSnapshotV2({ pollMs: 1_000 }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(urls.length).toBeGreaterThan(1);

    only.unmount();
    const afterUnmount = urls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(urls.length).toBe(afterUnmount);
  });

  it('keeps the last-good snapshot across a tab hide/show cycle', async () => {
    const urls = installFetch();
    const hook = renderHook(() => useSnapshotV2());
    await waitFor(() => expect(hook.result.current.data).not.toBeNull());
    const fetchesBeforeHide = urls.length;

    act(() => setDocumentVisibility('hidden'));
    expect(hook.result.current.data).not.toBeNull();

    act(() => setDocumentVisibility('visible'));
    expect(hook.result.current.data).not.toBeNull();
    await waitFor(() => expect(urls.length).toBeGreaterThan(fetchesBeforeHide));
  });

  it('shows last-good data, not the error state, when the return-to-tab refetch fails', async () => {
    let fail = false;
    globalThis.fetch = vi.fn(async () => {
      if (fail) throw new TypeError('fetch failed');
      return { ok: true, status: 200, json: async () => snapshotBody() } as Response;
    }) as unknown as typeof fetch;

    const hook = renderHook(() => useSnapshotV2());
    await waitFor(() => expect(hook.result.current.data).not.toBeNull());

    fail = true;
    act(() => setDocumentVisibility('hidden'));
    act(() => setDocumentVisibility('visible'));
    await waitFor(() => expect(hook.result.current.error).not.toBeNull());
    expect(hook.result.current.data).not.toBeNull();
  });

  it('does not hand a remounted caller a snapshot from an earlier visit', async () => {
    installFetch();
    const first = renderHook(() => useSnapshotV2());
    await waitFor(() => expect(first.result.current.data).not.toBeNull());
    first.unmount();

    const again = renderHook(() => useSnapshotV2());
    expect(again.result.current.data).toBeNull();
    expect(again.result.current.loading).toBe(true);
  });
});

describe('useSnapshotV2 push during a read', () => {
  function gatedFetch() {
    const gates: Array<(body: ReturnType<typeof snapshotBody>) => void> = [];
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          gates.push((body) => resolve({ ok: true, status: 200, json: async () => body } as Response));
        }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    return { gates, fetchMock };
  }
  const pushDirty = () => act(() => void [...signal.handlers].forEach((handler) => handler()));

  it('reads once more when a push lands during a read, so the stale answer does not stay', async () => {
    const { gates, fetchMock } = gatedFetch();
    const { result } = renderHook(() => useSnapshotV2({ pollMs: 0 }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    pushDirty();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => gates[0]({ ...snapshotBody(), generatedAt: 'old' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await act(async () => gates[1]({ ...snapshotBody(), generatedAt: 'new' }));
    await waitFor(() => expect(result.current.data?.generatedAt).toBe('new'));
  });

  it('many pushes during one read cost one extra read, not one each', async () => {
    const { gates, fetchMock } = gatedFetch();
    renderHook(() => useSnapshotV2({ pollMs: 0 }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    pushDirty();
    pushDirty();
    pushDirty();
    await act(async () => gates[0](snapshotBody()));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await act(async () => gates[1](snapshotBody()));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not read again after a read that no push touched', async () => {
    const { gates, fetchMock } = gatedFetch();
    renderHook(() => useSnapshotV2({ pollMs: 0 }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => gates[0](snapshotBody()));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reads when the network returns', async () => {
    const urls = installFetch();
    renderHook(() => useSnapshotV2({ pollMs: 0 }));
    await waitFor(() => expect(urls).toHaveLength(1));
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => expect(urls).toHaveLength(2));
  });

  it('sends the first read while hidden, nothing more until shown again', async () => {
    setDocumentVisibility('hidden');
    const urls = installFetch();
    renderHook(() => useSnapshotV2({ pollMs: 0 }));
    await waitFor(() => expect(urls).toHaveLength(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(urls).toHaveLength(1);
    act(() => setDocumentVisibility('visible'));
    await waitFor(() => expect(urls).toHaveLength(2));
  });
});
