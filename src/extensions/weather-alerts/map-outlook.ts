import { instrumentedFetchJson } from '../../shared/util/instrumented-fetch.js';
import type { WeatherAir, WeatherNowcast, WeatherOutlookDay } from '../../shared/contracts/shared/weather-wire.js';
import { cachedWeatherData, CURRENT_WEATHER_TTL_MS, weatherCacheKey, type WeatherReadBudget } from './map-cache.js';
import { hourGrid } from './map-hourly.js';
import type { WeatherMapPlace } from './map-types.js';
import { OUTLOOK_PERIOD_KEYS, dayOffsetOfHour } from '../../shared/contracts/shared/weather-outlook.js';

export const OUTLOOK_SLOW_TTL_MS = 60 * 60_000;
const DAYS = 7;
const NOWCAST_CELLS = 8;
const NOWCAST_FETCHED = 16;
const QUARTER_MS = 15 * 60_000;

export const DAYS_USABLE_STALE_MS = 12 * 60 * 60_000;
export const AIR_USABLE_STALE_MS = 6 * 60 * 60_000;
export const NOWCAST_USABLE_STALE_MS = 30 * 60_000;

type Options = { fetchHttp?: typeof fetch; cacheRoot?: string; now?: number } & WeatherReadBudget;

function budgetOf(options: Options, usableStaleMs: number) {
  return {
    usableStaleMs: options.serveStale ? usableStaleMs : undefined,
    maxWaitMs: options.maxWaitMs,
    refreshAheadMs: options.refreshAheadMs,
  };
}

interface Json {
  [key: string]: unknown;
}

async function readJson(url: URL, options: Options, label: string, source: string): Promise<Json> {
  const raw = await instrumentedFetchJson(url, {
    source,
    label,
    timeoutMs: 10_000,
    circuitBreaker: true,
    fetchImpl: options.fetchHttp,
  });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${label} response is not an object`);
  return raw as Json;
}

function numbers(value: unknown): Array<number | null> {
  return Array.isArray(value) ? value.map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)) : [];
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

export async function fetchOutlookDays(
  place: WeatherMapPlace,
  timeZone: string,
  options: Options = {},
): Promise<WeatherOutlookDay[]> {
  return cachedWeatherData(
    `weather-daily7-v1:${weatherCacheKey([place.latitude, place.longitude, timeZone])}`,
    OUTLOOK_SLOW_TTL_MS,
    async () => {
      const url = new URL('https://api.open-meteo.com/v1/forecast');
      url.searchParams.set('latitude', String(place.latitude));
      url.searchParams.set('longitude', String(place.longitude));
      url.searchParams.set(
        'daily',
        'weather_code,temperature_2m_min,temperature_2m_max,precipitation_sum,precipitation_probability_max',
      );
      url.searchParams.set('timezone', timeZone);
      url.searchParams.set('forecast_days', String(DAYS));
      const daily = (await readJson(url, options, 'Daily weather', 'open-meteo-daily')).daily as Json | undefined;
      const dates = strings(daily?.time);
      if (dates.length === 0) throw new Error('Daily weather fields missing');
      const code = numbers(daily?.weather_code);
      const low = numbers(daily?.temperature_2m_min);
      const high = numbers(daily?.temperature_2m_max);
      const rain = numbers(daily?.precipitation_sum);
      const probability = numbers(daily?.precipitation_probability_max);
      return dates.map((date, i) => ({
        date,
        code: code[i] ?? null,
        lowC: low[i] ?? null,
        highC: high[i] ?? null,
        precipitationMm: rain[i] ?? null,
        precipitationProbability: probability[i] ?? null,
      }));
    },
    { root: options.cacheRoot, now: options.now, staleOnError: true, ...budgetOf(options, DAYS_USABLE_STALE_MS) },
  );
}

interface CachedNowcast {
  time: string[];
  rain: Array<number | null>;
}

export async function fetchNowcast(place: WeatherMapPlace, options: Options = {}): Promise<WeatherNowcast> {
  const now = options.now ?? Date.now();
  const raw = await cachedWeatherData<CachedNowcast>(
    `weather-nowcast-v1:${weatherCacheKey([place.latitude, place.longitude])}`,
    CURRENT_WEATHER_TTL_MS,
    async () => {
      const url = new URL('https://api.open-meteo.com/v1/forecast');
      url.searchParams.set('latitude', String(place.latitude));
      url.searchParams.set('longitude', String(place.longitude));
      url.searchParams.set('minutely_15', 'precipitation');
      url.searchParams.set('forecast_minutely_15', String(NOWCAST_FETCHED));
      url.searchParams.set('timezone', 'GMT');
      const block = (await readJson(url, options, 'Nowcast', 'open-meteo-nowcast')).minutely_15 as Json | undefined;
      const time = strings(block?.time).map((t) => `${t}:00Z`);
      if (time.length === 0) throw new Error('Nowcast fields missing');
      return { time, rain: numbers(block?.precipitation) };
    },
    { root: options.cacheRoot, now, staleOnError: true, ...budgetOf(options, NOWCAST_USABLE_STALE_MS) },
  );
  const cells = raw.time
    .map((endAt, i) => ({ endAt: new Date(endAt).toISOString(), precipitationMm: raw.rain[i] ?? null }))
    .filter((cell) => Date.parse(cell.endAt) > now)
    .slice(0, NOWCAST_CELLS);
  if (cells.length < NOWCAST_CELLS) throw new Error('Nowcast does not reach two hours ahead');
  return { stepMinutes: QUARTER_MS / 60_000, interpolated: true, cells };
}

interface CachedAir {
  current: Json;
  time: string[];
  usAqi: Array<number | null>;
}

export async function fetchAir(place: WeatherMapPlace, timeZone: string, options: Options = {}): Promise<WeatherAir> {
  const now = options.now ?? Date.now();
  const raw = await cachedWeatherData<CachedAir>(
    `weather-air-v1:${weatherCacheKey([place.latitude, place.longitude])}`,
    OUTLOOK_SLOW_TTL_MS,
    async () => {
      const url = new URL('https://air-quality-api.open-meteo.com/v1/air-quality');
      url.searchParams.set('latitude', String(place.latitude));
      url.searchParams.set('longitude', String(place.longitude));
      url.searchParams.set('current', 'us_aqi,pm2_5,pm10,ozone,nitrogen_dioxide');
      url.searchParams.set('hourly', 'us_aqi');
      url.searchParams.set('timezone', 'GMT');
      url.searchParams.set('forecast_days', '5');
      const body = await readJson(url, options, 'Air quality', 'open-meteo-air');
      const current = body.current as Json | undefined;
      const hourly = body.hourly as Json | undefined;
      const time = strings(hourly?.time).map((t) => `${t}:00Z`);
      if (!current || typeof current.time !== 'string' || time.length === 0)
        throw new Error('Air quality fields missing');
      return { current, time, usAqi: numbers(hourly?.us_aqi) };
    },
    { root: options.cacheRoot, now, staleOnError: true, ...budgetOf(options, AIR_USABLE_STALE_MS) },
  );
  const value = (key: string): number | null => {
    const v = raw.current[key];
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  };
  const hours = hourGrid(now);
  const at = new Map(raw.time.map((t, i) => [Date.parse(t), i]));
  const hourly = hours.map((hour) => raw.usAqi[at.get(Date.parse(hour)) ?? -1] ?? null);
  const maxima = new Map<string, number>();
  hours.forEach((hour, i) => {
    const aqi = hourly[i];
    if (aqi === null) return;
    const key = OUTLOOK_PERIOD_KEYS[dayOffsetOfHour(Date.parse(hour) + 1, now, timeZone)];
    if (key) maxima.set(key, Math.max(maxima.get(key) ?? Number.NEGATIVE_INFINITY, aqi));
  });
  const currentTime = String(raw.current.time);
  return {
    standard: 'us-aqi',
    modelled: true,
    current: {
      time: new Date(`${currentTime}Z`).toISOString(),
      usAqi: value('us_aqi'),
      pm2_5: value('pm2_5'),
      pm10: value('pm10'),
      ozone: value('ozone'),
      nitrogenDioxide: value('nitrogen_dioxide'),
    },
    hourly: { startAt: hours[0], usAqi: hourly },
    periods: {
      today: maxima.get('today') ?? null,
      tomorrow: maxima.get('tomorrow') ?? null,
      dayAfter: maxima.get('dayAfter') ?? null,
    },
  };
}
