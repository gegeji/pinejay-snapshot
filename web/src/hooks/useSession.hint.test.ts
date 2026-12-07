import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useSession, wasSignedIn } from './useSession';

function answerSession(authenticated: boolean) {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify({ configured: true, authenticated, username: 'someone' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ),
  );
}

describe('the sign-in hint', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  it('is kept after a signed-in probe and holds no identity', async () => {
    answerSession(true);
    const { result } = renderHook(() => useSession());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(wasSignedIn()).toBe(true);
    expect(JSON.stringify(window.localStorage)).not.toContain('someone');
  });

  it('is cleared when the probe finds no session', async () => {
    window.localStorage.setItem('nanoclaw-signed-in', '1');
    answerSession(false);
    const { result } = renderHook(() => useSession());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(wasSignedIn()).toBe(false);
  });

  it('is cleared when the probe fails', async () => {
    window.localStorage.setItem('nanoclaw-signed-in', '1');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline');
      }),
    );
    const { result } = renderHook(() => useSession());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(wasSignedIn()).toBe(false);
  });
});
