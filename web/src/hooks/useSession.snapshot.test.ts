import { renderHook, waitFor, act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { memorySnapshotBackend } from '../test/memorySnapshotBackend';
import { __setSnapshotBackendForTest, readSnapshot, writeSnapshot } from '../lib/snapshotStorage';
import { useSession } from './useSession';

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

let backend: ReturnType<typeof memorySnapshotBackend>;
beforeEach(() => {
  backend = memorySnapshotBackend();
  __setSnapshotBackendForTest(backend);
});
afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
  __setSnapshotBackendForTest(undefined);
});

describe('the phone snapshot follows the session', () => {
  it('belongs to the signed-in identity, including the local operator', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ configured: true, authenticated: true, username: 'local-operator', provider: 'local' })),
    );
    const { result } = renderHook(() => useSession());
    await waitFor(() => expect(result.current.authenticated).toBe(true));
    await waitFor(async () => expect(await writeSnapshot('/a', 1, { a: 1 })).toBe('stored'));
    expect(await readSnapshot('/a', 1)).not.toBeNull();
    expect([...backend.records.values()].find((r) => r.owner)?.owner).toBe('local:local-operator');
  });

  it('is deleted when logout succeeds', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ configured: true, authenticated: true, username: 'alice', provider: 'passkey' }))
      .mockResolvedValueOnce(json({ ok: true }))
      .mockResolvedValueOnce(json({ configured: true, authenticated: false }));
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useSession());
    await waitFor(() => expect(result.current.authenticated).toBe(true));
    await waitFor(async () => expect(await writeSnapshot('/a', 1, { a: 1 })).toBe('stored'));
    await act(async () => result.current.logout());
    expect(backend.records.size).toBe(0);
    expect(await readSnapshot('/a', 1)).toBeNull();
  });

  it('is deleted when the probe says the session is gone, and kept when the probe fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ configured: true, authenticated: true, username: 'alice', provider: 'passkey' })),
    );
    const first = renderHook(() => useSession());
    await waitFor(() => expect(first.result.current.authenticated).toBe(true));
    await waitFor(async () => expect(await writeSnapshot('/a', 1, { a: 1 })).toBe('stored'));
    first.unmount();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline');
      }),
    );
    const offline = renderHook(() => useSession());
    await waitFor(() => expect(offline.result.current.loading).toBe(false));
    expect(await readSnapshot('/a', 1)).not.toBeNull();
    offline.unmount();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ configured: true, authenticated: false })),
    );
    const out = renderHook(() => useSession());
    await waitFor(() => expect(out.result.current.loading).toBe(false));
    await waitFor(async () => expect(await readSnapshot('/a', 1)).toBeNull());
    expect(backend.records.size).toBe(0);
  });
});
