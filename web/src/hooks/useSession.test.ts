import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

import { useSession } from './useSession';

afterEach(() => vi.restoreAllMocks());

describe('useSession', () => {
  it('reflects an authenticated session from GET /api/auth/session', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ configured: true, authenticated: true, username: 'operator', provider: 'passkey' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useSession());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.configured).toBe(true);
    expect(result.current.authenticated).toBe(true);
    expect(result.current.username).toBe('operator');
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/session', expect.anything());
  });

  it('surfaces the fail-closed unconfigured state', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ configured: false, authenticated: false }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useSession());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.configured).toBe(false);
    expect(result.current.authenticated).toBe(false);
  });

  it('logout() clears the session and re-probes', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ configured: true, authenticated: true, username: 'operator' }),
      })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: true }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ configured: true, authenticated: false }) });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useSession());
    await waitFor(() => expect(result.current.authenticated).toBe(true));

    await act(async () => {
      await result.current.logout();
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/logout', expect.objectContaining({ method: 'POST' }));
    await waitFor(() => expect(result.current.authenticated).toBe(false));
  });
});

describe('session failure facts and logout reality', () => {
  const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status });
  it.each([new Error('private English error'), new Error('内部错误')])(
    'fails closed with a product failure and recovers via one explicit probe',
    async (error) => {
      const fetchMock = vi
        .fn()
        .mockRejectedValueOnce(error)
        .mockRejectedValueOnce(error)
        .mockResolvedValueOnce(json(200, { configured: false, authenticated: false }));
      vi.stubGlobal('fetch', fetchMock);
      const { result } = renderHook(() => useSession());
      await waitFor(() => expect(result.current.loading).toBe(false), { timeout: 3000 });
      expect(result.current.authenticated).toBe(false);
      expect(result.current.error?.code).toBe('auth_session_check_failed');
      await act(() => result.current.refresh());
      expect(result.current.error).toBeNull();
      expect(result.current.configured).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    },
  );
  it.each([
    null,
    [],
    { configured: 'false', authenticated: true },
    { configured: true },
    { configured: true, authenticated: true, username: 4 },
  ])('rejects malformed session state %j', async (body) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(200, body)));
    const { result } = renderHook(() => useSession());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error?.code).toBe('auth_invalid_session_response');
    expect(result.current.authenticated).toBe(false);
  });
  it.each(['http', 'network', 'json'] as const)(
    'preserves %s logout failure after exactly one real refresh and later refreshes',
    async (kind) => {
      const initial = json(200, { configured: true, authenticated: true, username: 'demo-operator' });
      const fetchMock = vi.fn().mockResolvedValueOnce(initial);
      if (kind === 'network') fetchMock.mockRejectedValueOnce(new Error('private network'));
      else
        fetchMock.mockResolvedValueOnce(
          kind === 'http' ? json(500, { error: 'logout_failed' }) : new Response('invalid JSON', { status: 200 }),
        );
      fetchMock.mockImplementation(async () =>
        json(200, { configured: true, authenticated: true, username: 'demo-operator' }),
      );
      vi.stubGlobal('fetch', fetchMock);
      const { result } = renderHook(() => useSession());
      await waitFor(() => expect(result.current.authenticated).toBe(true));
      await act(() => result.current.logout());
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(result.current.authenticated).toBe(true);
      const failure = result.current.logoutFailure;
      expect(failure).not.toBeNull();
      await act(() => result.current.refresh());
      expect(result.current.logoutFailure).toEqual(failure);
      expect(result.current.authenticated).toBe(true);
      await act(async () => result.current.clearLogoutFailure?.());
      expect(result.current.logoutFailure).toBeNull();
    },
  );
  it('keeps failed logout visible when the refresh confirms signed-out reality', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(200, { configured: true, authenticated: true }))
      .mockResolvedValueOnce(json(500, { error: 'logout_failed' }))
      .mockResolvedValueOnce(json(200, { configured: true, authenticated: false }));
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useSession());
    await waitFor(() => expect(result.current.authenticated).toBe(true));
    await act(() => result.current.logout());
    expect(result.current.authenticated).toBe(false);
    expect(result.current.logoutFailure?.code).toBe('auth_logout_failed');
  });
  it('does not turn a successful logout followed by failed refresh into a guessed session', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(200, { configured: true, authenticated: true }))
      .mockResolvedValueOnce(json(200, { ok: true }))
      .mockRejectedValueOnce(new Error('private read error'))
      .mockRejectedValueOnce(new Error('private read error'));
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useSession());
    await waitFor(() => expect(result.current.authenticated).toBe(true));
    await act(() => result.current.logout());
    expect(result.current.logoutFailure).toBeNull();
    expect(result.current.error?.code).toBe('auth_session_check_failed');
    expect(result.current.authenticated).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
  it('accepts trusted-local logout no-op and preserves the authenticated local session', async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(async (path: string) =>
        json(
          200,
          path.endsWith('/logout')
            ? { ok: true, local: true }
            : { configured: true, authenticated: true, provider: 'local' },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useSession());
    await waitFor(() => expect(result.current.provider).toBe('local'));
    await act(() => result.current.logout());
    expect(result.current.authenticated).toBe(true);
    expect(result.current.logoutFailure).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
