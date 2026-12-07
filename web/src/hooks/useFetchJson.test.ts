import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useFetchJson } from './useFetchJson';

afterEach(() => vi.restoreAllMocks());

function stubResponse(response: Partial<Response>): void {
  globalThis.fetch = vi.fn().mockResolvedValue(response) as unknown as typeof fetch;
}

describe('useFetchJson error message', () => {
  it('keeps the server error text after the status so read-failure states can quote it', async () => {
    stubResponse({
      ok: false,
      status: 502,
      json: async () => ({ error: 'nMem server unreachable at 127.0.0.1:14242' }),
    });
    const { result } = renderHook(() => useFetchJson('/api/example'));
    await waitFor(() =>
      expect(result.current.error?.message).toBe('HTTP 502: nMem server unreachable at 127.0.0.1:14242'),
    );
  });

  it('falls back to the status when the body is not JSON or names no error', async () => {
    stubResponse({
      ok: false,
      status: 503,
      json: async () => {
        throw new SyntaxError('Unexpected token');
      },
    });
    const { result } = renderHook(() => useFetchJson('/api/example'));
    await waitFor(() => expect(result.current.error?.message).toBe('HTTP 503'));
  });
});

it('retains structured failure state for a non-2xx response without exposing it as data', async () => {
  stubResponse({
    ok: false,
    status: 500,
    json: async () => ({
      ok: false,
      error: 'legacy timeout',
      errorCode: 'task_cancel_confirm_timeout',
      errorMessage: { key: 'productError.taskCancelConfirmTimeout', params: {} },
    }),
  });
  const { result } = renderHook(() => useFetchJson('/api/example'));
  await waitFor(() => expect(result.current.error).toHaveProperty('failure.code', 'task_cancel_confirm_timeout'));
  expect(result.current.data).toBeNull();
  expect(result.current.error?.message).toBe('HTTP 500: legacy timeout');
});

it('does not store aborted body reads as product errors', async () => {
  stubResponse({
    ok: false,
    status: 500,
    json: async () => {
      throw new DOMException('aborted', 'AbortError');
    },
  });
  const { result } = renderHook(() => useFetchJson('/api/example'));
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.error).toBeNull();
});

describe('useFetchJson background refresh', () => {
  it('refreshes over existing data without reporting loading', async () => {
    let release: ((value: Response) => void) | undefined;
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ n: 1 }));
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
    const { result } = renderHook(() => useFetchJson<{ n: number }>('/api/example'));
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.data).toEqual({ n: 1 }));
    expect(result.current.loading).toBe(false);
    expect(result.current.refreshing).toBe(false);

    fetch.mockImplementationOnce(() => new Promise<Response>((resolve) => (release = resolve)));
    let settled: Promise<void> | undefined;
    act(() => {
      settled = result.current.refresh();
    });
    expect(result.current.refreshing).toBe(true);
    expect(result.current.loading).toBe(false);
    expect(result.current.data).toEqual({ n: 1 });
    await act(async () => {
      release?.(Response.json({ n: 2 }));
      await settled;
    });
    expect(result.current.data).toEqual({ n: 2 });
    expect(result.current.refreshing).toBe(false);
  });

  it('keeps the same data reference when a refresh returns the same payload', async () => {
    globalThis.fetch = vi
      .fn()
      .mockImplementation(async () => Response.json({ rows: [1, 2] })) as unknown as typeof fetch;
    const { result } = renderHook(() => useFetchJson<{ rows: number[] }>('/api/example'));
    await waitFor(() => expect(result.current.data).not.toBeNull());
    const first = result.current.data;
    await act(() => result.current.refresh());
    expect(result.current.data).toBe(first);
  });

  it('reports loading again for a new url that has no data yet', async () => {
    globalThis.fetch = vi
      .fn()
      .mockImplementation(async (url: string) => Response.json({ url })) as unknown as typeof fetch;
    const { result, rerender } = renderHook(({ url }) => useFetchJson<{ url: string }>(url), {
      initialProps: { url: '/api/a' },
    });
    await waitFor(() => expect(result.current.dataUrl).toBe('/api/a'));
    rerender({ url: '/api/b' });
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.dataUrl).toBe('/api/b'));
    expect(result.current.loading).toBe(false);
  });
});

describe('useFetchJson overlapping requests', () => {
  it('an older response that arrives after a newer one never replaces its data', async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    globalThis.fetch = vi.fn(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    ) as unknown as typeof fetch;
    const { result } = renderHook(() => useFetchJson<{ v: string }>('/api/example'));
    await waitFor(() => expect(resolvers).toHaveLength(1));
    let second!: Promise<void>;
    act(() => {
      second = result.current.refresh();
    });
    await waitFor(() => expect(resolvers).toHaveLength(2));
    const answer = (v: string) => ({ ok: true, status: 200, json: async () => ({ v }) });
    await act(async () => {
      resolvers[1](answer('new'));
      await second;
    });
    await act(async () => {
      resolvers[0](answer('old'));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(result.current.data).toEqual({ v: 'new' });
  });
});
