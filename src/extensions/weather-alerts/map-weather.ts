import { instrumentedFetchJson } from '../../shared/util/instrumented-fetch.js';
import { cachedWeatherData, CURRENT_WEATHER_TTL_MS, weatherCacheKey, type WeatherReadBudget } from './map-cache.js';
import type { WeatherMapCurrent, WeatherMapPlace } from './map-types.js';

export const CURRENT_USABLE_STALE_MS = 2 * 60 * 60_000;

export async function fetchMapCurrentWeather(
  places: readonly WeatherMapPlace[],
  options: { fetchHttp?: typeof fetch; cacheRoot?: string; now?: number } & WeatherReadBudget = {},
): Promise<Map<string, WeatherMapCurrent>> {
  const now = options.now ?? Date.now();
  const result = new Map<string, WeatherMapCurrent>();
  for (let start = 0; start < places.length; start += 60) {
    const batch = places.slice(start, start + 60);
    const key = `weather-current-v1:${weatherCacheKey(batch.map((p) => [p.id, p.latitude, p.longitude]))}`;
    const values = await cachedWeatherData(
      key,
      CURRENT_WEATHER_TTL_MS,
      async () => {
        const url = new URL('https://api.open-meteo.com/v1/forecast');
        url.searchParams.set('latitude', batch.map((p) => p.latitude).join(','));
        url.searchParams.set('longitude', batch.map((p) => p.longitude).join(','));
        url.searchParams.set('current', 'temperature_2m,weather_code,is_day');
        url.searchParams.set('timezone', 'GMT');
        url.searchParams.set('forecast_days', '1');
        const raw = await instrumentedFetchJson(url, {
          source: 'open-meteo-current',
          label: 'Current weather',
          timeoutMs: 8_000,
          circuitBreaker: true,
          fetchImpl: options.fetchHttp,
        });
        const rows = (Array.isArray(raw) ? raw : [raw]) as Array<{
          current?: { temperature_2m?: number; weather_code?: number; time?: string; is_day?: number };
        }>;
        if (rows.length !== batch.length) throw new Error('Current weather location count mismatch');
        return rows.map((row) => {
          const c = row.current;
          if (!c?.time || !Number.isFinite(c.temperature_2m) || !Number.isInteger(c.weather_code))
            throw new Error('Current weather fields missing');
          return { temperatureC: c.temperature_2m!, code: c.weather_code!, time: `${c.time}Z`, isDay: c.is_day === 1 };
        });
      },
      {
        root: options.cacheRoot,
        now,
        staleOnError: true,
        usableStaleMs: options.serveStale ? CURRENT_USABLE_STALE_MS : undefined,
        maxWaitMs: options.maxWaitMs,
        refreshAheadMs: options.refreshAheadMs,
      },
    );
    batch.forEach((p, i) => {
      const value = values[i];
      const age = now - Date.parse(value.time);
      result.set(p.id, age >= 0 && age <= 30 * 60_000 ? value : { ...value, temperatureC: null, code: -1 });
    });
  }
  return result;
}
