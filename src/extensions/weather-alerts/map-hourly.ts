import { instrumentedFetchJson } from '../../shared/util/instrumented-fetch.js';
import { cachedWeatherData, weatherCacheKey, type WeatherReadBudget } from './map-cache.js';
import type { WeatherMapPlace } from './map-types.js';
import { readPlaceHourly } from './place-forecast.js';
import { HOURLY_HORIZON_HOURS, hourGrid } from './hour-grid.js';

export { HOURLY_HORIZON_HOURS, hourGrid };

const FORECAST_DAYS = 5;

export const TOWN_HOURLY_TTL_MS = 60 * 60_000;
export const TOWN_HOURLY_USABLE_STALE_MS = 6 * 60 * 60_000;

export interface HourlySeries {
  temperatureC: Array<number | null>;
  code: Array<number | null>;
  isDay: boolean[];
  precipitationMm?: Array<number | null>;
  precipitationProbability?: Array<number | null>;
}

export interface HourlyForecast {
  hours: string[];
  places: Record<string, HourlySeries>;
}

interface HourlyRow {
  hourly?: {
    time?: string[];
    temperature_2m?: Array<number | null>;
    weather_code?: Array<number | null>;
    is_day?: number[];
  };
}

interface CachedRow {
  time: string[];
  t: Array<number | null>;
  code: Array<number | null>;
  day: number[];
}

type Options = { fetchHttp?: typeof fetch; cacheRoot?: string; now?: number } & WeatherReadBudget;

async function fetchTownRows(batch: readonly WeatherMapPlace[], options: Options): Promise<CachedRow[]> {
  const key = `weather-hourly-v2:town:${weatherCacheKey(batch.map((p) => [p.id, p.latitude, p.longitude]))}`;
  return cachedWeatherData(
    key,
    TOWN_HOURLY_TTL_MS,
    async () => {
      const url = new URL('https://api.open-meteo.com/v1/forecast');
      url.searchParams.set('latitude', batch.map((p) => p.latitude).join(','));
      url.searchParams.set('longitude', batch.map((p) => p.longitude).join(','));
      url.searchParams.set('hourly', 'temperature_2m,weather_code,is_day');
      url.searchParams.set('timezone', 'GMT');
      url.searchParams.set('forecast_days', String(FORECAST_DAYS));
      const raw = await instrumentedFetchJson(url, {
        source: 'open-meteo-towns-hourly',
        label: 'Hourly weather',
        timeoutMs: 10_000,
        circuitBreaker: true,
        fetchImpl: options.fetchHttp,
      });
      const list = (Array.isArray(raw) ? raw : [raw]) as HourlyRow[];
      if (list.length !== batch.length) throw new Error('Hourly weather location count mismatch');
      return list.map((row) => {
        const h = row.hourly;
        if (!h?.time || !h.temperature_2m || !h.weather_code || !h.is_day)
          throw new Error('Hourly weather fields missing');
        return { time: h.time.map((t) => `${t}:00Z`), t: h.temperature_2m, code: h.weather_code, day: h.is_day };
      });
    },
    {
      root: options.cacheRoot,
      now: options.now,
      staleOnError: true,
      usableStaleMs: options.serveStale ? TOWN_HOURLY_USABLE_STALE_MS : undefined,
      maxWaitMs: options.maxWaitMs,
      refreshAheadMs: options.refreshAheadMs,
    },
  );
}

export const PAGE_STALE_MS = 60 * 60_000;

export async function fetchMapHourlyForecast(
  places: readonly WeatherMapPlace[],
  options: Options = {},
): Promise<HourlyForecast> {
  const now = options.now ?? Date.now();
  const hours = hourGrid(now);
  const result: HourlyForecast = { hours, places: {} };
  let failure: unknown = null;
  const focusReads = places
    .filter((p) => p.focus)
    .map(async (place) => {
      try {
        const forecast = await readPlaceHourly(place, { ...options, now, maxStaleMs: PAGE_STALE_MS });
        result.places[place.id] = {
          temperatureC: forecast.temperatureC,
          code: forecast.code,
          isDay: forecast.isDay,
          precipitationMm: forecast.precipitationMm,
          precipitationProbability: forecast.precipitationProbability,
        };
        // eslint-disable-next-line no-catch-all/no-catch-all
      } catch (error) {
        failure = error;
      }
    });
  const towns = places.filter((p) => !p.focus);
  const townReads: Array<Promise<void>> = [];
  for (let start = 0; start < towns.length; start += 60) {
    const batch = towns.slice(start, start + 60);
    townReads.push(
      (async () => {
        let rows: CachedRow[];
        try {
          rows = await fetchTownRows(batch, options);
          // eslint-disable-next-line no-catch-all/no-catch-all
        } catch (error) {
          failure = error;
          return;
        }
        batch.forEach((place, index) => {
          const row = rows[index];
          const at = new Map(row.time.map((t, i) => [Date.parse(t), i]));
          const pick = <T>(values: T[] | undefined, fallback: T): T[] =>
            hours.map((hour) => values?.[at.get(Date.parse(hour)) ?? -1] ?? fallback);
          result.places[place.id] = {
            temperatureC: pick<number | null>(row.t, null),
            code: pick<number | null>(row.code, null),
            isDay: pick<number>(row.day, 1).map((v) => v === 1),
          };
        });
      })(),
    );
  }
  await Promise.all([...focusReads, ...townReads]);
  if (Object.keys(result.places).length === 0 && failure) throw failure;
  return result;
}
