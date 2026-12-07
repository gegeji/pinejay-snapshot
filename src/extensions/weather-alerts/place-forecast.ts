import { instrumentedFetchJson } from '../../shared/util/instrumented-fetch.js';
import { cachedWeatherData, CURRENT_WEATHER_TTL_MS, weatherCacheKey, type WeatherReadBudget } from './map-cache.js';
import { recordForecastSourceResult } from './forecast-health.js';
import { hourGrid } from './hour-grid.js';
import type { WeatherMapPlace } from './map-types.js';
import { fetchQWeatherHourly } from './qweather-source.js';
import type { QWeatherConfig } from './qweather-client.js';
import { weatherKindFromQWeather } from './assets/visuals.mjs';

export type ForecastSourceName = 'open-meteo' | 'qweather';

export interface PlaceHourly {
  hours: string[];
  temperatureC: Array<number | null>;
  code: Array<number | null>;
  isDay: boolean[];
  precipitationMm: Array<number | null>;
  precipitationProbability: Array<number | null>;
  uvIndex: Array<number | null>;
  gustKmh: Array<number | null>;
  visibilityM: Array<number | null>;
  source: ForecastSourceName;
  readAt: string;
}

interface CachedHourly {
  source: ForecastSourceName;
  readAt: string;
  time: string[];
  t: Array<number | null>;
  code: Array<number | null>;
  day: number[];
  rain: Array<number | null>;
  probability: Array<number | null>;
  uv: Array<number | null>;
  gust: Array<number | null>;
  visibility: Array<number | null>;
}

export const PLACE_HOURLY_USABLE_STALE_MS = 6 * 60 * 60_000;

export interface PlaceForecastOptions extends WeatherReadBudget {
  now?: number;
  cacheRoot?: string;
  fetchHttp?: typeof fetch;
  maxStaleMs?: number;
  qweather?: QWeatherConfig | null;
}

const OPEN_METEO_DAYS = 5;

function numbers(value: unknown, label: string): Array<number | null> {
  if (!Array.isArray(value)) throw new Error(`Hourly ${label} missing`);
  return value.map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : null));
}

function optional(value: unknown, length: number): Array<number | null> {
  return Array.isArray(value) ? numbers(value, '') : Array.from({ length }, () => null);
}

async function readOpenMeteo(
  place: WeatherMapPlace,
  options: PlaceForecastOptions,
  readAt: string,
): Promise<CachedHourly> {
  const url = new URL('https://api.open-meteo.com/v1/forecast');
  url.searchParams.set('latitude', String(place.latitude));
  url.searchParams.set('longitude', String(place.longitude));
  url.searchParams.set(
    'hourly',
    'temperature_2m,weather_code,is_day,precipitation,precipitation_probability,uv_index,wind_gusts_10m,visibility',
  );
  url.searchParams.set('wind_speed_unit', 'kmh');
  url.searchParams.set('timezone', 'GMT');
  url.searchParams.set('forecast_days', String(OPEN_METEO_DAYS));
  const reply = await instrumentedFetchJson(url, {
    source: 'open-meteo-forecast',
    label: 'Hourly weather',
    timeoutMs: 10_000,
    events: false,
    circuitBreaker: true,
    fetchImpl: options.fetchHttp,
  });
  const hourly = jsonObject(jsonObject(reply)?.hourly);
  if (!Array.isArray(hourly?.time)) throw new Error('Hourly weather fields missing');
  const time = (hourly.time as string[]).map((t) => `${t}:00Z`);
  const n = time.length;
  return {
    source: 'open-meteo',
    readAt,
    time,
    t: optional(hourly.temperature_2m, n),
    code: optional(hourly.weather_code, n),
    day: optional(hourly.is_day, n).map((v) => (v === 0 ? 0 : 1)),
    rain: numbers(hourly.precipitation, 'rain'),
    probability: numbers(hourly.precipitation_probability, 'rain probability'),
    uv: optional(hourly.uv_index, n),
    gust: optional(hourly.wind_gusts_10m, n),
    visibility: optional(hourly.visibility, n),
  };
}

function jsonObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? { ...value } : undefined;
}

const WMO_OF_KIND: Record<string, number> = {
  'clear-day': 0,
  'clear-night': 0,
  'partly-cloudy-day': 2,
  'partly-cloudy-night': 2,
  overcast: 3,
  fog: 45,
  drizzle: 51,
  'freezing-rain': 66,
  sleet: 66,
  rain: 61,
  'heavy-rain': 65,
  snow: 71,
  showers: 80,
  thunderstorm: 95,
  'thunder-hail': 96,
};

export function wmoFromQWeather(code: string | null): number | null {
  if (!code) return null;
  return WMO_OF_KIND[weatherKindFromQWeather(code, true)] ?? null;
}

async function readQWeather(
  place: WeatherMapPlace,
  options: PlaceForecastOptions,
  readAt: string,
): Promise<CachedHourly> {
  const hours = await fetchQWeatherHourly(place, {
    config: options.qweather,
    fetchHttp: options.fetchHttp,
    now: options.now,
  });
  return {
    source: 'qweather',
    readAt,
    time: hours.map((h) => h.endsAt),
    t: hours.map((h) => h.temperatureC),
    code: hours.map((h) => wmoFromQWeather(h.conditionCode)),
    day: hours.map((h) => (h.conditionCode && /^(15|35|45)\d$/.test(h.conditionCode) ? 0 : 1)),
    rain: hours.map((h) => h.precipitationMm),
    probability: hours.map((h) => h.precipitationProbability),
    uv: hours.map((h) => h.uvIndex),
    gust: hours.map((h) => h.gustKmh),
    visibility: hours.map((h) => h.visibilityM),
  };
}

function withComingRain(value: CachedHourly, now: number): CachedHourly {
  const rainy = new Set(value.time.filter((_, i) => value.rain[i] != null).map((t) => Date.parse(t)));
  if (!hourGrid(now).some((h) => rainy.has(Date.parse(h))))
    throw new Error('Hourly rain does not cover the coming hours');
  return value;
}

async function readSources(place: WeatherMapPlace, options: PlaceForecastOptions): Promise<CachedHourly> {
  const now = options.now ?? Date.now();
  const readAt = new Date(now).toISOString();
  let openMeteoError: unknown;
  try {
    const value = withComingRain(await readOpenMeteo(place, options, readAt), now);
    recordForecastSourceResult('open-meteo-forecast', null);
    return value;
    // eslint-disable-next-line no-catch-all/no-catch-all
  } catch (error) {
    openMeteoError = error;
  }
  if (options.qweather === null) {
    recordForecastSourceResult('open-meteo-forecast', openMeteoError);
    throw openMeteoError;
  }
  try {
    const value = withComingRain(await readQWeather(place, options, readAt), now);
    recordForecastSourceResult('open-meteo-forecast', openMeteoError, { backupServed: true });
    recordForecastSourceResult('qweather-hourly', null);
    return value;
  } catch (qweatherError) {
    recordForecastSourceResult('open-meteo-forecast', openMeteoError);
    if (!(qweatherError instanceof Error && /not configured/.test(qweatherError.message)))
      recordForecastSourceResult('qweather-hourly', qweatherError);
    const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
    throw new Error(`Open-Meteo: ${message(openMeteoError)}; QWeather: ${message(qweatherError)}`, {
      cause: qweatherError,
    });
  }
}

export async function readPlaceHourly(
  place: WeatherMapPlace,
  options: PlaceForecastOptions = {},
): Promise<PlaceHourly> {
  const now = options.now ?? Date.now();
  const raw = await cachedWeatherData<CachedHourly>(
    `place-hourly-v1:${weatherCacheKey([place.latitude, place.longitude])}`,
    CURRENT_WEATHER_TTL_MS,
    () => readSources(place, { ...options, now }),
    {
      root: options.cacheRoot,
      now,
      maxStaleMs: options.maxStaleMs,
      usableStaleMs: options.serveStale ? PLACE_HOURLY_USABLE_STALE_MS : undefined,
      maxWaitMs: options.maxWaitMs,
      refreshAheadMs: options.refreshAheadMs,
    },
  );
  const hours = hourGrid(now);
  const at = new Map(raw.time.map((t, i) => [Date.parse(t), i]));
  const pick = <T>(values: T[], fallback: T): T[] => hours.map((h) => values[at.get(Date.parse(h)) ?? -1] ?? fallback);
  const rain = pick<number | null>(raw.rain, null);
  if (rain.every((v) => v === null))
    throw new Error(`Hourly forecast from ${raw.source} does not cover the coming hours`);
  return {
    hours,
    temperatureC: pick(raw.t, null),
    code: pick(raw.code, null),
    isDay: pick(raw.day, 1).map((v) => v === 1),
    precipitationMm: rain,
    precipitationProbability: pick(raw.probability, null),
    uvIndex: pick(raw.uv, null),
    gustKmh: pick(raw.gust, null),
    visibilityM: pick(raw.visibility, null),
    source: raw.source,
    readAt: raw.readAt,
  };
}
