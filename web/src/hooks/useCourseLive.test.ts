import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useCourseStream } from './useCourseLive';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((e: { data: string }) => void) | null = null;
  onopen: (() => void) | null = null;
  closed = false;
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  close() {
    this.closed = true;
  }
}

function setVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  document.dispatchEvent(new Event('visibilitychange'));
}

function stubStreamFetch() {
  const fetchMock = vi.fn(
    async () =>
      ({ ok: true, status: 200, json: async () => ({ items: [], cursor: null, hasMore: false }) }) as Response,
  );
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('EventSource', FakeEventSource as unknown as typeof EventSource);
  return fetchMock;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
  Reflect.deleteProperty(document, 'visibilityState');
});

describe('useCourseStream page visibility', () => {
  it('holds no connection and sends no request while hidden, and catches up on return', async () => {
    const fetchMock = stubStreamFetch();
    const onChanged = vi.fn();
    renderHook(() => useCourseStream('course-1', onChanged));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(FakeEventSource.instances).toHaveLength(1);

    act(() => setVisibility('hidden'));
    expect(FakeEventSource.instances[0].closed).toBe(true);
    const whileHidden = fetchMock.mock.calls.length;

    act(() => setVisibility('visible'));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(whileHidden));
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[1].closed).toBe(false);
    expect(onChanged).toHaveBeenCalled();
  });

  it('stops the 30 second safety-net read while hidden', async () => {
    vi.useFakeTimers();
    const fetchMock = stubStreamFetch();
    renderHook(() => useCourseStream('course-1'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    act(() => setVisibility('hidden'));
    const before = fetchMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(fetchMock.mock.calls.length).toBe(before);
  });

  it('sends the first read on a page that stays hidden, but no connection and no timer read', async () => {
    vi.useFakeTimers();
    setVisibility('hidden');
    const fetchMock = stubStreamFetch();
    renderHook(() => useCourseStream('course-1'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(FakeEventSource.instances).toHaveLength(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
