import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useRuntimeNow } from './useRuntimeNow';

const SAMPLE = {
  sampledAt: '2026-10-20T12:00:00.000Z',
  containers: { running: 2, list: [] },
  resources: { hostRssMb: 512, cpuLoad1m: 1.5, dbSizeMb: 100, dataDirMb: 2000 },
  sessions: { active: 9, running: 2 },
  cost: { todayUsd: 3.2, todayTokens: 120000 },
};

afterEach(() => vi.restoreAllMocks());

function stubFetch(responses: Array<'ok' | 'fail'>) {
  const fetchMock = vi.fn(async () => {
    const next = responses.shift() ?? 'ok';
    if (next === 'fail') throw new Error('network down');
    return { ok: true, status: 200, json: async () => SAMPLE } as Response;
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

describe('useRuntimeNow', () => {
  it('keeps the last good sample when a later read fails', async () => {
    stubFetch(['ok', 'fail', 'fail']);
    const { result } = renderHook(() => useRuntimeNow(0));
    await waitFor(() => expect(result.current.data.sampledAt).toBe(SAMPLE.sampledAt));

    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.error?.message).toBe('network down');
    expect(result.current.data).toEqual(SAMPLE);
  });

  it('stays unsampled when the first read fails', async () => {
    stubFetch(['fail', 'fail']);
    const { result } = renderHook(() => useRuntimeNow(0));
    await waitFor(() => expect(result.current.loading).toBe(false), { timeout: 3000 });
    expect(result.current.error).not.toBeNull();
    expect(result.current.data.sampledAt).toBeNull();
    expect(result.current.data.sessions).toEqual({ active: null, running: null });
  });
});
