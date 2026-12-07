import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

import { useChronicleConversations } from './useChronicleConversations';

afterEach(() => vi.restoreAllMocks());

describe('useChronicleConversations', () => {
  it('loads the conversation list', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ conversations: [{ thread_id: 'a', title: 'A', created_at: 't', last_active_at: 't' }] }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useChronicleConversations());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.conversations.map((c) => c.thread_id)).toEqual(['a']);
  });

  it('create() POSTs and returns the new threadId', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ conversations: [] }) })
      .mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({ threadId: 'conv-new' }) })
      .mockResolvedValue({ ok: true, status: 200, json: async () => ({ conversations: [] }) });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useChronicleConversations());
    await waitFor(() => expect(result.current.loading).toBe(false));
    const id = await result.current.create();
    expect(id).toBe('conv-new');
    expect(fetchMock).toHaveBeenCalledWith('/api/chronicle/conversations', expect.objectContaining({ method: 'POST' }));
  });

  it('surfaces a non-2xx list load as an error instead of an empty list', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ error: 'dashboard_auth_not_configured' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useChronicleConversations());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe('HTTP 503');
    expect(result.current.failure?.code).toBe('chronicle_chat_list_failed');
    expect(result.current.conversations).toEqual([]);
  });
});
