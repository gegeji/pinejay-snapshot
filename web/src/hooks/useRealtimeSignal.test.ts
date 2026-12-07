import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import { useRealtimeSignal } from './useRealtimeSignal';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  url: string;
  closed = false;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  emit(data: string) {
    this.onmessage?.({ data });
  }
  close() {
    this.closed = true;
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  FakeEventSource.instances = [];
});

function stubEventSource() {
  vi.stubGlobal('EventSource', FakeEventSource as unknown as typeof EventSource);
}

describe('useRealtimeSignal', () => {
  it('invokes onEvent for a matching type and ignores non-matching / malformed frames', () => {
    stubEventSource();
    const onEvent = vi.fn();
    const { unmount } = renderHook(() => useRealtimeSignal('/api/runtime-board/stream', ['snapshot-dirty'], onEvent));

    const es = FakeEventSource.instances[0];
    act(() => es.emit(JSON.stringify({ topic: 'board', seq: 1, type: 'snapshot-dirty', payload: null })));
    expect(onEvent).toHaveBeenCalledTimes(1);

    act(() => es.emit(JSON.stringify({ type: 'reply-delta' })));
    act(() => es.emit('not json'));
    act(() => es.emit(JSON.stringify({ noType: true })));
    expect(onEvent).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('shares ONE EventSource per endpoint and fans out to every subscriber', () => {
    stubEventSource();
    const a = vi.fn();
    const b = vi.fn();
    const hookA = renderHook(() => useRealtimeSignal('/api/runtime-board/stream', ['snapshot-dirty'], a));
    const hookB = renderHook(() => useRealtimeSignal('/api/runtime-board/stream', ['snapshot-dirty'], b));

    expect(FakeEventSource.instances).toHaveLength(1);

    act(() => FakeEventSource.instances[0].emit(JSON.stringify({ type: 'snapshot-dirty' })));
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);

    hookA.unmount();
    expect(FakeEventSource.instances[0].closed).toBe(false);
    hookB.unmount();
    expect(FakeEventSource.instances[0].closed).toBe(true);
  });

  it('always fires the latest callback without reopening the stream on re-render', () => {
    stubEventSource();
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = renderHook(
      ({ cb }) => useRealtimeSignal('/api/runtime-board/stream', ['snapshot-dirty'], cb),
      {
        initialProps: { cb: first },
      },
    );
    expect(FakeEventSource.instances).toHaveLength(1);

    rerender({ cb: second });
    expect(FakeEventSource.instances).toHaveLength(1);

    act(() => FakeEventSource.instances[0].emit(JSON.stringify({ type: 'snapshot-dirty' })));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('degrades to a no-op (poll-only) when EventSource is unavailable', () => {
    vi.stubGlobal('EventSource', undefined as unknown as typeof EventSource);
    const onEvent = vi.fn();
    expect(() =>
      renderHook(() => useRealtimeSignal('/api/runtime-board/stream', ['snapshot-dirty'], onEvent)),
    ).not.toThrow();
    expect(onEvent).not.toHaveBeenCalled();
  });
  describe('tab visibility', () => {
    const setVisibility = (state: 'visible' | 'hidden') => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    afterEach(() => {
      Reflect.deleteProperty(document, 'visibilityState');
    });

    it('closes the stream while the tab is hidden and reopens it, with a refetch, when shown again', () => {
      stubEventSource();
      const onEvent = vi.fn();
      const { unmount } = renderHook(() => useRealtimeSignal('/api/runtime-board/stream', ['snapshot-dirty'], onEvent));
      expect(FakeEventSource.instances).toHaveLength(1);

      act(() => setVisibility('hidden'));
      expect(FakeEventSource.instances[0].closed).toBe(true);
      expect(onEvent).not.toHaveBeenCalled();

      act(() => setVisibility('visible'));
      expect(FakeEventSource.instances).toHaveLength(2);
      expect(FakeEventSource.instances[1].closed).toBe(false);
      expect(onEvent).toHaveBeenCalledTimes(1);

      act(() => FakeEventSource.instances[1].emit(JSON.stringify({ type: 'snapshot-dirty' })));
      expect(onEvent).toHaveBeenCalledTimes(2);

      unmount();
      expect(FakeEventSource.instances[1].closed).toBe(true);
    });

    it('does not open a stream for a tab that mounts hidden until it is shown', () => {
      stubEventSource();
      setVisibility('hidden');
      const onEvent = vi.fn();
      const { unmount } = renderHook(() => useRealtimeSignal('/api/runtime-board/stream', ['snapshot-dirty'], onEvent));
      expect(FakeEventSource.instances).toHaveLength(0);
      act(() => setVisibility('visible'));
      expect(FakeEventSource.instances).toHaveLength(1);
      expect(onEvent).toHaveBeenCalledTimes(1);
      unmount();
    });

    it('keeps one shared stream per endpoint across a hide and show', () => {
      stubEventSource();
      const a = vi.fn();
      const b = vi.fn();
      const hookA = renderHook(() => useRealtimeSignal('/api/runtime-board/stream', ['snapshot-dirty'], a));
      const hookB = renderHook(() => useRealtimeSignal('/api/runtime-board/stream', ['snapshot-dirty'], b));
      act(() => setVisibility('hidden'));
      act(() => setVisibility('visible'));
      expect(FakeEventSource.instances.filter((es) => !es.closed)).toHaveLength(1);
      expect(a).toHaveBeenCalledTimes(1);
      expect(b).toHaveBeenCalledTimes(1);
      hookA.unmount();
      hookB.unmount();
    });
  });
});
