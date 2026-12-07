import { useMemo } from 'react';

import { apiFetch, isTransportFailure } from '../lib/apiFetch.js';
import { requestFreshQueries, useQueries, useQuery } from '../lib/queryCache.js';
import type {
  WeatherForecast,
  WeatherHistory,
  WeatherOutlook,
  WeatherOverview,
} from '../../../src/shared/contracts/shared/weather-wire';

export type {
  WeatherFocusPlace,
  WeatherForecast,
  WeatherGroup,
  WeatherAir,
  WeatherHistory,
  WeatherHistoryRow,
  WeatherNowcast,
  WeatherOutlook,
  WeatherOutlookDay,
  WeatherOutlookPeriod,
  WeatherOverview,
  WeatherPeriod,
  WeatherPlace,
  WeatherReading,
  WeatherWarning,
} from '../../../src/shared/contracts/shared/weather-wire';

const POLL_MS = 15 * 60_000;
const BASE = '/api/runtime-board/weather-alerts/';

export interface WeatherRead<T> {
  data: T | null;
  loading: boolean;
  failed: boolean;
  unreachable: boolean;
  dataAt: number | null;
  fromSnapshot: boolean;
}

async function readJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const res = await apiFetch(`${BASE}${path}`, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

export function retryWeatherReads(): void {
  void requestFreshQueries(BASE);
}

const PERSIST = { version: 1 } as const;

function useWeatherRead<T>(path: string): WeatherRead<T> {
  const query = useQuery<T>(`${BASE}${path}`, (signal) => readJson<T>(path, signal), {
    pollMs: POLL_MS,
    persist: PERSIST,
  });
  return {
    data: query.data,
    loading: query.status === 'loading',
    failed: query.error !== null,
    unreachable: isTransportFailure(query.error),
    dataAt: query.dataAt,
    fromSnapshot: query.fromSnapshot,
  };
}

function usePlaceReads<T>(kind: 'forecast' | 'outlook', ids: readonly string[]): Map<string, T> {
  const joined = ids.join('\n');
  const list = useMemo(() => (joined ? joined.split('\n') : []), [joined]);
  const keys = useMemo(() => list.map((id) => `${BASE}${kind}?location=${encodeURIComponent(id)}`), [list, kind]);
  const { states } = useQueries<T>(keys, (key, signal) => readJson<T>(key.slice(BASE.length), signal), {
    pollMs: POLL_MS,
    persist: PERSIST,
  });
  return useMemo(() => {
    const byId = new Map<string, T>();
    list.forEach((id, index) => {
      const data = states[index]?.data;
      if (data) byId.set(id, data);
    });
    return byId;
  }, [list, states]);
}

export function useWeatherOverview(): WeatherRead<WeatherOverview> {
  return useWeatherRead<WeatherOverview>('overview');
}

export function useWeatherForecasts(ids: readonly string[]): Map<string, WeatherForecast> {
  return usePlaceReads<WeatherForecast>('forecast', ids);
}

export function useWeatherOutlooks(ids: readonly string[]): Map<string, WeatherOutlook> {
  return usePlaceReads<WeatherOutlook>('outlook', ids);
}

export function useWeatherHistory(): WeatherRead<WeatherHistory> {
  return useWeatherRead<WeatherHistory>('alerts/history?days=7');
}
