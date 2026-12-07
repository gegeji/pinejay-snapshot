import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { __resetQueryCacheForTest } from '../lib/queryCache';
import { useWeatherOverview } from './useWeatherPanel';

afterEach(() => {
  __resetQueryCacheForTest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, 'visibilityState');
});

describe('weather reads on a page that reports itself hidden', () => {
  it('sends one first read and no polling reads while hidden', async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ groups: [] }) }) as Response);
    vi.stubGlobal('fetch', fetchMock);
    renderHook(() => useWeatherOverview());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60 * 60_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
