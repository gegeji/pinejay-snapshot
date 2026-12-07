import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

import { useChronicleChat } from './useChronicleChat';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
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

describe('useChronicleChat', () => {
  it('loads history then re-reads persisted timestamps after an SSE message', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ messages: [{ role: 'user', content: '问', timestamp: 't0' }] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          messages: [
            { role: 'user', content: '问', timestamp: 't0' },
            { role: 'assistant', content: '答', timestamp: 'persisted-t1' },
          ],
        }),
      });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('EventSource', FakeEventSource as unknown as typeof EventSource);

    const { result } = renderHook(() => useChronicleChat('conv-1'));
    await waitFor(() => expect(result.current.messages.length).toBe(1));

    act(() => {
      FakeEventSource.instances[0].emit(JSON.stringify({ role: 'assistant', content: '答' }));
    });
    await waitFor(() =>
      expect(result.current.messages[result.current.messages.length - 1]).toMatchObject({
        role: 'assistant',
        content: '答',
        timestamp: 'persisted-t1',
      }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('send() appends only the user message returned by durable history', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ messages: [] }) })
      .mockResolvedValueOnce({ ok: true, status: 202, json: async () => ({ ok: true }) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ messages: [{ role: 'user', content: '本月事件', timestamp: 'persisted-user-t1' }] }),
      });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('EventSource', FakeEventSource as unknown as typeof EventSource);

    const { result } = renderHook(() => useChronicleChat('conv-1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      await result.current.send('本月事件');
    });
    expect(result.current.messages).toContainEqual({
      role: 'user',
      content: '本月事件',
      timestamp: 'persisted-user-t1',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/chronicle/conversations/conv-1/messages',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('surfaces a non-2xx history load as an error instead of an empty conversation', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        json: async () => ({ error: 'unauthenticated' }),
      }),
    );
    vi.stubGlobal('EventSource', FakeEventSource as unknown as typeof EventSource);

    const { result } = renderHook(() => useChronicleChat('conv-1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe('HTTP 401');
    expect(result.current.readFailure?.code).toBe('chronicle_chat_read_failed');
    expect(result.current.sendFailure).toBeNull();
    expect(result.current.messages).toEqual([]);
  });

  it('surfaces a non-2xx send() as an error rather than a silently-confirmed message', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ messages: [] }) })
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({ ok: false, error: 'web channel not ready' }),
      });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('EventSource', FakeEventSource as unknown as typeof EventSource);

    const { result } = renderHook(() => useChronicleChat('conv-1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      await result.current.send('本月事件');
    });
    expect(result.current.error).toBe('HTTP 503');
    expect(result.current.sendFailure?.code).toBe('chronicle_chat_send_failed');
    expect(result.current.readFailure).toBeNull();
    expect(result.current.messages).toEqual([]);
  });

  describe('page visibility', () => {
    function setVisibility(state: 'visible' | 'hidden'): void {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
    }
    afterEach(() => Reflect.deleteProperty(document, 'visibilityState'));

    const historyResponse = (n: number) => ({
      ok: true,
      status: 200,
      json: async () => ({
        messages: Array.from({ length: n }, (_, i) => ({ role: 'user', content: `m${i}`, timestamp: `t${i}` })),
      }),
    });

    it('closes its own stream while hidden and reopens it and reloads the history on return', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce(historyResponse(1)).mockResolvedValueOnce(historyResponse(2));
      vi.stubGlobal('fetch', fetchMock);
      vi.stubGlobal('EventSource', FakeEventSource as unknown as typeof EventSource);

      const { result } = renderHook(() => useChronicleChat('conv-1'));
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
      expect(fetchMock).toHaveBeenCalledTimes(1);

      act(() => setVisibility('hidden'));
      expect(FakeEventSource.instances[0].closed).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      act(() => setVisibility('visible'));
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2));
      expect(FakeEventSource.instances[1].closed).toBe(false);
      await waitFor(() => expect(result.current.messages).toHaveLength(2));
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('reads the history again once the rebuilt connection is open, so a reply made in between shows once', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(historyResponse(1)) // first load
        .mockResolvedValueOnce(historyResponse(1)) // resume read: the reply does not exist yet
        .mockResolvedValue(historyResponse(2)); // after the connection opened: the reply is there
      vi.stubGlobal('fetch', fetchMock);
      vi.stubGlobal('EventSource', FakeEventSource as unknown as typeof EventSource);

      const { result } = renderHook(() => useChronicleChat('conv-1'));
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
      act(() => setVisibility('hidden'));
      act(() => setVisibility('visible'));
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      await act(async () => {});
      expect(result.current.messages).toHaveLength(1);

      await act(async () => FakeEventSource.instances[1].onopen?.());
      await waitFor(() => expect(result.current.messages).toHaveLength(2));
      expect(result.current.messages.map((m) => m.content)).toEqual(['m0', 'm1']);
    });

    it('a slower older history read never replaces a newer answer', async () => {
      let releaseOld!: () => void;
      const oldRead = new Promise<void>((resolve) => {
        releaseOld = resolve;
      });
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(historyResponse(1))
        .mockImplementationOnce(async () => {
          await oldRead;
          return historyResponse(2);
        })
        .mockResolvedValue(historyResponse(3));
      vi.stubGlobal('fetch', fetchMock);
      vi.stubGlobal('EventSource', FakeEventSource as unknown as typeof EventSource);
      const { result } = renderHook(() => useChronicleChat('conv-1'));
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
      act(() => FakeEventSource.instances[0].emit(JSON.stringify({ role: 'assistant', content: 'a' })));
      act(() => FakeEventSource.instances[0].emit(JSON.stringify({ role: 'assistant', content: 'b' })));
      await waitFor(() => expect(result.current.messages).toHaveLength(3));
      await act(async () => releaseOld());
      expect(result.current.messages).toHaveLength(3);
    });
  });
});
