import { act, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APPROVALS_ENDPOINT, useApprovalQueue } from './useApprovalQueue';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, 'visibilityState');
});

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  document.dispatchEvent(new Event('visibilitychange'));
}

const rows = [{ id: 'DEV-demo', approval: { id: 'request-1' } }];
const queueCalls = (fetch: ReturnType<typeof vi.fn>) =>
  fetch.mock.calls.filter(([url]) => String(url) === APPROVALS_ENDPOINT).length;

function Count({ onRender }: { onRender?: () => void }) {
  const queue = useApprovalQueue();
  onRender?.();
  return <span>{queue.data?.length ?? '-'}</span>;
}

describe('useApprovalQueue', () => {
  it('serves several consumers from one request and polls slowly as a fallback', async () => {
    const intervals: Array<{ fn: () => void; ms: number }> = [];
    const realSetInterval = window.setInterval.bind(window);
    vi.spyOn(window, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
      intervals.push({ fn, ms: ms ?? 0 });
      return realSetInterval(() => {}, 1_000_000);
    }) as typeof window.setInterval);
    const fetch = vi.fn().mockImplementation(async () => Response.json(rows));
    vi.stubGlobal('fetch', fetch);
    const view = render(
      <>
        <Count />
        <Count />
      </>,
    );
    await waitFor(() => expect(view.getAllByText('1')).toHaveLength(2));
    expect(queueCalls(fetch)).toBe(1);
    const polls = intervals.filter((entry) => entry.ms >= 1000);
    expect(polls.map((entry) => entry.ms)).toEqual([60_000]);
    await act(async () => polls[0]!.fn());
    expect(queueCalls(fetch)).toBe(2);
  });

  it('runs one follow-up for triggers that arrive while a request is in flight', async () => {
    const releases: Array<() => void> = [];
    const fetch = vi.fn().mockImplementation(async () => {
      await new Promise<void>((resolve) => releases.push(resolve));
      return Response.json(rows);
    });
    vi.stubGlobal('fetch', fetch);
    const { result } = renderHook(() => useApprovalQueue());
    await waitFor(() => expect(releases).toHaveLength(1));
    act(() => {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('focus'));
      void result.current.refresh();
    });
    expect(queueCalls(fetch)).toBe(1);
    await act(async () => releases[0]!());
    await waitFor(() => expect(queueCalls(fetch)).toBe(2));
    await act(async () => releases[1]!());
    expect(result.current.data).toEqual(rows);
    expect(queueCalls(fetch)).toBe(2);
  });

  it('does not re-render consumers when a refresh returns the same queue', async () => {
    const fetch = vi.fn().mockImplementation(async () => Response.json(rows));
    vi.stubGlobal('fetch', fetch);
    let renders = 0;
    const view = render(<Count onRender={() => renders++} />);
    await waitFor(() => expect(view.getByText('1')).toBeInTheDocument());
    const before = renders;
    await act(async () => window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(queueCalls(fetch)).toBe(2));
    await act(async () => {});
    expect(renders).toBe(before);
  });

  it('stops refreshing once the last consumer unmounts', async () => {
    const fetch = vi.fn().mockImplementation(async () => Response.json(rows));
    vi.stubGlobal('fetch', fetch);
    const view = render(<Count />);
    await waitFor(() => expect(view.getByText('1')).toBeInTheDocument());
    view.unmount();
    window.dispatchEvent(new Event('focus'));
    expect(queueCalls(fetch)).toBe(1);
  });

  it('sends nothing while the tab is hidden and refreshes once on return', async () => {
    const intervals: Array<{ fn: () => void; ms: number }> = [];
    const realSetInterval = window.setInterval.bind(window);
    vi.spyOn(window, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
      intervals.push({ fn, ms: ms ?? 0 });
      return realSetInterval(() => {}, 1_000_000);
    }) as typeof window.setInterval);
    const fetch = vi.fn().mockImplementation(async () => Response.json(rows));
    vi.stubGlobal('fetch', fetch);
    const view = render(<Count />);
    await waitFor(() => expect(view.getByText('1')).toBeInTheDocument());
    const poll = intervals.find((entry) => entry.ms === 60_000)!;
    act(() => setVisibility('hidden'));
    await act(async () => {
      poll.fn();
      poll.fn();
    });
    expect(queueCalls(fetch)).toBe(1);
    await act(async () => setVisibility('visible'));
    await waitFor(() => expect(queueCalls(fetch)).toBe(2));
    act(() => setVisibility('hidden'));
    await act(async () => setVisibility('visible'));
    expect(queueCalls(fetch)).toBe(2);
  });
});
