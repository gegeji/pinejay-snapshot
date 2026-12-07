import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';

import { useEvents } from './useEvents';
import type { EventView } from '../types-events.js';

afterEach(() => vi.restoreAllMocks());

function ev(id: string, occurredAt: string): EventView {
  return {
    id,
    kind: 'agent.mcp-tool-error',
    severity: 'error',
    occurredAt,
    agentGroupId: null,
    sessionId: null,
    taskId: null,
    causationId: null,
    summary: id,
    detail: {},
  };
}

describe('useEvents', () => {
  it('loadMore keeps advancing the backward cursor across an intervening background poll', async () => {
    const page1 = { events: [ev('e3', 't3'), ev('e2', 't2')], hasMore: true, nextSince: 't2' };
    const page2 = { events: [ev('e1', 't1')], hasMore: false, nextSince: null };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.includes('before=t2') ? page2 : page1;
      return { ok: true, status: 200, json: async () => body } as Response;
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { result } = renderHook(() => useEvents({ pollMs: 5000 }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data.map((e) => e.id)).toEqual(['e3', 'e2']);
    expect(result.current.nextSince).toBe('t2');

    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.nextSince).toBe('t2');

    await act(async () => {
      await result.current.loadMore();
    });
    expect(result.current.data.map((e) => e.id)).toEqual(['e3', 'e2', 'e1']);
    expect(result.current.nextSince).toBeNull();
    expect(result.current.hasMore).toBe(false);

    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.nextSince).toBeNull();
    expect(result.current.hasMore).toBe(false);
  });

  it('sends both halves of the cursor so a same-timestamp burst is paged exactly', async () => {
    const page1 = { events: [ev('e3', 't2'), ev('e2', 't2')], hasMore: true, nextSince: 't2', nextBeforeId: 'e2' };
    const page2 = { events: [ev('e1', 't1')], hasMore: false, nextSince: null, nextBeforeId: null };

    const urls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      const body = url.includes('beforeId=e2') ? page2 : page1;
      return { ok: true, status: 200, json: async () => body } as Response;
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { result } = renderHook(() => useEvents({ pollMs: 0 }));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.loadMore();
    });

    const loadMoreUrl = urls.find((u) => u.includes('before='));
    expect(loadMoreUrl).toBeDefined();
    expect(loadMoreUrl).toContain('before=t2');
    expect(loadMoreUrl).toContain('beforeId=e2');
    expect(result.current.data.map((e) => e.id)).toEqual(['e3', 'e2', 'e1']);
  });

  it('omits beforeId when the host does not supply one', async () => {
    const page1 = { events: [ev('e3', 't3'), ev('e2', 't2')], hasMore: true, nextSince: 't2' };
    const page2 = { events: [ev('e1', 't1')], hasMore: false, nextSince: null };

    const urls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      return { ok: true, status: 200, json: async () => (url.includes('before=t2') ? page2 : page1) } as Response;
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { result } = renderHook(() => useEvents({ pollMs: 0 }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      await result.current.loadMore();
    });

    const loadMoreUrl = urls.find((u) => u.includes('before='));
    expect(loadMoreUrl).not.toContain('beforeId');
    expect(result.current.data.map((e) => e.id)).toEqual(['e3', 'e2', 'e1']);
  });

  it('keeps the shown events and total while a changed query refetches when asked to', async () => {
    let release: () => void = () => {};
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('since=later')) await new Promise<void>((resolve) => (release = resolve));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          events: [ev(url.includes('since=later') ? 'new' : 'old', 't')],
          hasMore: false,
          nextSince: null,
          total: 1,
        }),
      } as Response;
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { result, rerender } = renderHook(
      ({ since }) => useEvents({ since, includeTotal: true, keepWhileRefetching: true }),
      {
        initialProps: { since: 'earlier' },
      },
    );
    await waitFor(() => expect(result.current.data.map((e) => e.id)).toEqual(['old']));

    rerender({ since: 'later' });
    expect(result.current.data.map((e) => e.id)).toEqual(['old']);
    expect(result.current.total).toBe(1);
    expect(result.current.hasLoaded).toBe(true);

    await act(async () => release());
    await waitFor(() => expect(result.current.data.map((e) => e.id)).toEqual(['new']));
  });
});
