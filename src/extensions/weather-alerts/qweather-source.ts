import { cachedWeatherData } from './map-cache.js';
import { recordForecastSourceResult } from './forecast-health.js';
import { registeredAreaWarningCoverage } from './map-coverage.js';
import { readQWeatherConfig, requestQWeather, type QWeatherConfig } from './qweather-client.js';
import type { NormalizedWeatherAlert, WeatherAlertAreaRow } from './types.js';
import type { WeatherMapPlace } from './map-types.js';

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid QWeather object');
  return value as Record<string, unknown>;
}
function string(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Missing QWeather string');
  return value;
}
function instant(value: unknown): string {
  const text = string(value);
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(text) || !Number.isFinite(Date.parse(text)))
    throw new Error('Invalid QWeather timestamp');
  return text;
}

export interface QWeatherPeriod {
  key: 'day' | 'night';
  startAt: string;
  endAt: string;
  lowC: number;
  highC: number;
  conditionCode: string;
  conditionText: string;
  precipitationMm: number | null;
  precipitationProbability: number | null;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function periodRain(
  period: Record<string, unknown>,
): Pick<QWeatherPeriod, 'precipitationMm' | 'precipitationProbability'> {
  const rain = period.precipitation;
  if (!rain || typeof rain !== 'object') return { precipitationMm: null, precipitationProbability: null };
  const amount = (rain as Record<string, unknown>).amount as Record<string, unknown> | undefined;
  const mm = amount && amount.unit === 'mm' ? optionalNumber(amount.value) : null;
  const probability = optionalNumber((rain as Record<string, unknown>).probability);
  return {
    precipitationMm: mm !== null && mm >= 0 ? mm : null,
    precipitationProbability:
      probability !== null && probability >= 0 && probability <= 1 ? Math.round(probability * 100) : null,
  };
}

export function parseQWeatherPeriods(raw: unknown, date: string, timeZone: string): QWeatherPeriod[] {
  const days = object(raw).days;
  if (!Array.isArray(days)) throw new Error('QWeather daily response has no days');
  const format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const day = days
    .map(object)
    .find((entry) => format.format(new Date(instant(object(entry.daytime).forecastStartTime))) === date);
  if (!day) throw new Error('QWeather daily response does not cover requested date');
  const periods = (['day', 'night'] as const).map((key) => {
    const period = object(day[key === 'day' ? 'daytime' : 'nighttime']);
    const low = object(period.temperatureMin),
      high = object(period.temperatureMax);
    if (
      low.unit !== '°C' ||
      high.unit !== '°C' ||
      typeof low.value !== 'number' ||
      typeof high.value !== 'number' ||
      !Number.isFinite(low.value) ||
      !Number.isFinite(high.value) ||
      low.value > high.value
    )
      throw new Error('Invalid QWeather period temperatures');
    const condition = object(period.condition);
    const startAt = instant(period.forecastStartTime),
      endAt = instant(period.forecastEndTime);
    if (Date.parse(startAt) >= Date.parse(endAt)) throw new Error('Invalid QWeather period interval');
    return {
      key,
      startAt,
      endAt,
      lowC: low.value,
      highC: high.value,
      conditionCode: string(condition.code),
      conditionText: string(condition.text),
      ...periodRain(period),
    };
  });
  if (Date.parse(periods[0].endAt) !== Date.parse(periods[1].startAt))
    throw new Error('QWeather periods are not contiguous');
  return periods;
}

export function parseQWeatherWarnings(
  raw: unknown,
  area: WeatherAlertAreaRow,
  now = Date.now(),
): NormalizedWeatherAlert[] {
  const root = object(raw),
    metadata = object(root.metadata);
  if (
    metadata.zeroResult === true &&
    (root.alerts === undefined || (Array.isArray(root.alerts) && !root.alerts.length))
  )
    return [];
  if (!Array.isArray(root.alerts)) throw new Error('QWeather warning response has no alert array');
  return root.alerts
    .map(object)
    .flatMap((alert) => {
      const type = string(object(alert.messageType).code);
      if (!['alert', 'update', 'cancel'].includes(type)) throw new Error('Unknown QWeather alert lifecycle');
      if (type === 'cancel') return [];
      const issuedAt = instant(alert.issuedTime),
        expiresAt = instant(alert.expireTime);
      if (Date.parse(issuedAt) > now + 5 * 60_000) throw new Error('QWeather warning has a future issue time');
      if (Date.parse(expiresAt) <= now) return [];
      const headline = string(alert.headline),
        id = `qweather:${string(alert.id)}`;
      return [
        {
          sourceProvider: 'qweather' as const,
          areaName: area.area_name,
          file: id,
          identifier: id,
          reference: id,
          headline,
          type: typeof object(alert.eventType ?? {}).name === 'string' ? String(object(alert.eventType).name) : null,
          level:
            ({ white: '白色', blue: '蓝色', yellow: '黄色', orange: '橙色', red: '红色' } as Record<string, string>)[
              String(object(alert.color ?? {}).code)
            ] ?? null,
          issuedAt,
          expiresAt,
          content: string(alert.description),
          detailAvailable: true,
          sourceUrl: 'https://www.qweather.com/',
          coverage: 'local' as const,
          distanceKm: null,
          latitude: area.latitude,
          longitude: area.longitude,
        },
      ];
    })
    .filter((alert) => registeredAreaWarningCoverage(alert, area.area_name) !== 'excluded');
}

export async function fetchQWeatherWarnings(
  area: WeatherAlertAreaRow,
  options: { config?: QWeatherConfig; fetchHttp?: typeof fetch; cacheRoot?: string; now?: number } = {},
): Promise<NormalizedWeatherAlert[]> {
  const config = options.config ?? readQWeatherConfig();
  if (!config) throw new Error('QWeather is not configured');
  if (area.latitude === null || area.longitude === null) throw new Error('QWeather warning requires coordinates');
  const endpoint = `/weatheralert/v1/current/${area.latitude.toFixed(2)}/${area.longitude.toFixed(2)}?lang=zh`;
  const now = options.now ?? Date.now();
  const raw = await cachedWeatherData(
    `qweather:${config.budget.account}:${endpoint}`,
    15 * 60_000,
    async () => {
      const raw = await requestQWeather(config, endpoint, options.fetchHttp, new Date(now));
      parseQWeatherWarnings(raw, area, now);
      return raw;
    },
    { root: options.cacheRoot, now },
  );
  return parseQWeatherWarnings(raw, area, now);
}

function dailyCacheRequest(
  config: QWeatherConfig,
  place: WeatherMapPlace,
  timeZone: string,
  now: number,
): { key: string; endpoint: string } {
  const endpoint = `/weather/v1/daily/${place.latitude.toFixed(2)}/${place.longitude.toFixed(2)}?days=3&lang=zh`;
  const day = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(
    new Date(now),
  );
  return { key: `qweather-daily-v2:${config.budget.account}:${day}:${timeZone}:${endpoint}`, endpoint };
}

const PERIODS_TTL_MS = 60 * 60_000;

export async function fetchQWeatherPeriods(
  places: readonly WeatherMapPlace[],
  date: string,
  timeZone: string,
  options: { config?: QWeatherConfig; fetchHttp?: typeof fetch; cacheRoot?: string; now?: number } = {},
): Promise<Map<string, QWeatherPeriod[]>> {
  const config = options.config ?? readQWeatherConfig();
  if (!config) throw new Error('QWeather daily forecast is not configured');
  const now = options.now ?? Date.now();
  const result = new Map<string, QWeatherPeriod[]>();
  for (const place of places) {
    const { key, endpoint } = dailyCacheRequest(config, place, timeZone, now);
    const raw = await cachedWeatherData(
      key,
      PERIODS_TTL_MS,
      async () => {
        try {
          const value = await requestQWeather(config, endpoint, options.fetchHttp, new Date(now));
          parseQWeatherPeriods(value, new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date(now)), timeZone);
          recordForecastSourceResult('qweather-daily', null);
          return value;
        } catch (error) {
          recordForecastSourceResult('qweather-daily', error);
          throw error;
        }
      },
      { root: options.cacheRoot, now },
    );
    result.set(place.id, parseQWeatherPeriods(raw, date, timeZone));
  }
  return result;
}

export async function readCachedQWeatherPeriods(
  place: WeatherMapPlace,
  date: string,
  timeZone: string,
  options: { config?: QWeatherConfig; cacheRoot?: string; now?: number } = {},
): Promise<QWeatherPeriod[] | null> {
  const config = options.config ?? readQWeatherConfig();
  if (!config) return null;
  try {
    const raw = await cachedWeatherData<unknown>(
      dailyCacheRequest(config, place, timeZone, options.now ?? Date.now()).key,
      PERIODS_TTL_MS,
      () => Promise.reject(new Error('QWeather periods are not cached')),
      { root: options.cacheRoot, now: options.now },
    );
    return parseQWeatherPeriods(raw, date, timeZone);
    // eslint-disable-next-line no-catch-all/no-catch-all
  } catch {
    return null;
  }
}

export interface QWeatherHour {
  endsAt: string;
  temperatureC: number | null;
  conditionCode: string | null;
  precipitationMm: number | null;
  precipitationProbability: number | null;
  uvIndex: number | null;
  gustKmh: number | null;
  visibilityM: number | null;
}

function measured(value: unknown, units: Record<string, number>): number | null {
  if (!value || typeof value !== 'object') return null;
  const { value: amount, unit } = value as { value?: unknown; unit?: unknown };
  const factor = typeof unit === 'string' ? units[unit] : undefined;
  const number = optionalNumber(amount);
  return number === null || factor === undefined ? null : number * factor;
}

export function parseQWeatherHourly(raw: unknown): QWeatherHour[] {
  const hours = object(raw).hours;
  if (!Array.isArray(hours) || hours.length === 0) throw new Error('QWeather hourly response has no hours');
  return hours.map((entry) => {
    const hour = object(entry);
    const start = Date.parse(instant(hour.forecastTime));
    const condition =
      hour.condition && typeof hour.condition === 'object' ? (hour.condition as Record<string, unknown>) : {};
    const rain =
      hour.precipitation && typeof hour.precipitation === 'object'
        ? (hour.precipitation as Record<string, unknown>)
        : {};
    const probability = optionalNumber(rain.probability);
    const mm = measured(rain.amount, { mm: 1 });
    return {
      endsAt: new Date(start + 3_600_000).toISOString(),
      temperatureC: measured(hour.temperature, { '°C': 1 }),
      conditionCode: typeof condition.code === 'string' && condition.code ? condition.code : null,
      precipitationMm: mm !== null && mm >= 0 ? mm : null,
      precipitationProbability:
        probability !== null && probability >= 0 && probability <= 1 ? Math.round(probability * 100) : null,
      uvIndex: optionalNumber(hour.uvIndex),
      gustKmh: measured(hour.windGust, { 'km/h': 1, 'm/s': 3.6 }),
      visibilityM: measured(hour.visibility, { km: 1000, m: 1 }),
    };
  });
}

export async function fetchQWeatherHourly(
  place: WeatherMapPlace,
  options: { config?: QWeatherConfig | null; fetchHttp?: typeof fetch; now?: number } = {},
): Promise<QWeatherHour[]> {
  const config = options.config === undefined ? readQWeatherConfig() : options.config;
  if (!config) throw new Error('QWeather hourly forecast is not configured');
  const endpoint = `/weather/v1/hourly/${place.latitude.toFixed(2)}/${place.longitude.toFixed(2)}?hours=96&lang=zh`;
  return parseQWeatherHourly(
    await requestQWeather(config, endpoint, options.fetchHttp, new Date(options.now ?? Date.now())),
  );
}
