import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

import { useChronicleQuery, isQueryTable, isMultiSection } from './useChronicleQuery';

afterEach(() => vi.restoreAllMocks());

function mockFetch(body: unknown) {
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => body,
  }) as unknown as typeof fetch;
}

describe('useChronicleQuery', () => {
  it('exposes payload after a successful fetch', async () => {
    mockFetch({ ok: true, payload: { columns: ['id'], rows: [{ id: 1 }] } });
    const { result } = renderHook(() => useChronicleQuery('/api/chronicle/entities'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(isQueryTable(result.current.payload)).toBe(true);
    expect((result.current.payload as { rows: Array<{ id: number }> }).rows[0].id).toBe(1);
  });

  it('surfaces the error message on {ok:false}', async () => {
    mockFetch({ ok: false, error: 'boom' });
    const { result } = renderHook(() => useChronicleQuery('/api/chronicle/entities/9'));
    await waitFor(() => expect(result.current.error).toBe('boom'));
    expect(result.current.failure?.code).toBe('chronicle_read_failed');
  });

  it('idles when path is null (no fetch, not loading)', () => {
    const f = vi.fn();
    globalThis.fetch = f as unknown as typeof fetch;
    const { result } = renderHook(() => useChronicleQuery(null));
    expect(result.current.loading).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it('hides last-good data when an identity-bound path changes', async () => {
    let resolveSecond: (() => void) | undefined;
    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const id = String(input).endsWith('/2') ? 2 : 1;
      if (id === 1) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ ok: true, payload: { columns: ['id'], rows: [{ id }] } }),
        } as Response);
      }
      return new Promise<Response>((resolve) => {
        resolveSecond = () =>
          resolve({
            ok: true,
            status: 200,
            json: async () => ({ ok: true, payload: { columns: ['id'], rows: [{ id }] } }),
          } as Response);
      });
    }) as unknown as typeof fetch;

    const { result, rerender } = renderHook(
      ({ id }) => useChronicleQuery(`/api/chronicle/entities/${id}`, { identityBound: true }),
      { initialProps: { id: 1 } },
    );
    await waitFor(() => expect((result.current.payload as { rows: Array<{ id: number }> }).rows[0].id).toBe(1));
    rerender({ id: 2 });
    expect(result.current.payload).toBeNull();
    expect(result.current.loading).toBe(true);
    await act(async () => resolveSecond?.());
    await waitFor(() => expect((result.current.payload as { rows: Array<{ id: number }> }).rows[0].id).toBe(2));
  });

  it('guards distinguish the two payload shapes', () => {
    expect(isMultiSection({ sections: [] })).toBe(true);
    expect(isQueryTable({ columns: [], rows: [] })).toBe(true);
    expect(isMultiSection({ columns: [], rows: [] })).toBe(false);
    expect(isQueryTable({ sections: [] })).toBe(false);
  });
});

it('preserves legacy errors and derives a stable explanation from the actual Chronicle result code', async () => {
  mockFetch({ ok: false, code: 'CHRONICLE_INVALID_INPUT', error: 'internal invalid flag' });
  const { result } = renderHook(() => useChronicleQuery('/api/chronicle/statements'));
  await waitFor(() => expect(result.current.error).toBe('internal invalid flag'));
  expect(result.current.failure).toEqual({
    code: 'chronicle_invalid_input',
    message: { key: 'productError.chronicleInvalidInput', params: {} },
  });
});
