import type { DailyForecast, NormalizedWeatherAlert, WeatherAlertAreaRow } from './types.js';
import type { WeatherSourceDeps } from './sources.js';

const NWS_API = 'https://api.weather.gov';
const HTTP_TIMEOUT_MS = 5_000;
const USER_AGENT = 'NanoClawWeather/1.0 (personal Host weather monitor)';

export interface NwsPointMetadata {
  city: string | null;
  state: string | null;
  timeZone: string;
  forecastUrl: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function textField(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function officialApiUrl(value: unknown): string {
  const raw = textField(value);
  let url: URL;
  try {
    url = new URL(raw);
  } catch (err) {
    throw new Error('NWS response has no valid official forecast URL', { cause: err });
  }
  if (url.protocol !== 'https:' || url.hostname !== 'api.weather.gov') {
    throw new Error('NWS response forecast URL is outside api.weather.gov');
  }
  return url.toString();
}

async function fetchJson(url: string, deps: WeatherSourceDeps): Promise<unknown> {
  const response = await (deps.fetchHttp ?? fetch)(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'application/geo+json' },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`NWS returned HTTP ${response.status}`);
  return response.json();
}

export function nwsPointId(latitude: number, longitude: number): string {
  return `${latitude.toFixed(4)},${longitude.toFixed(4)}`;
}

export function parseNwsPointMetadata(raw: unknown): NwsPointMetadata {
  const properties = record(record(raw)?.properties);
  const relative = record(record(properties?.relativeLocation)?.properties);
  const timeZone = textField(properties?.timeZone);
  if (!properties || !timeZone) throw new Error('NWS point response is missing its time zone');
  return {
    city: textField(relative?.city) || null,
    state: textField(relative?.state) || null,
    timeZone,
    forecastUrl: officialApiUrl(properties.forecast),
  };
}

export async function fetchNwsPointMetadata(
  latitude: number,
  longitude: number,
  deps: WeatherSourceDeps = {},
): Promise<NwsPointMetadata> {
  return parseNwsPointMetadata(await fetchJson(`${NWS_API}/points/${nwsPointId(latitude, longitude)}`, deps));
}

function referenceField(value: unknown, fallback: string): string {
  if (!Array.isArray(value) || value.length === 0) return fallback;
  return JSON.stringify(value);
}

export function parseNwsAlerts(raw: unknown, areaName: string): NormalizedWeatherAlert[] {
  const root = record(raw);
  if (!root || !Array.isArray(root.features)) throw new Error('NWS active-alert response has no features array');
  return root.features.map((value, index) => {
    const feature = record(value);
    const properties = record(feature?.properties);
    const featureUrl = textField(feature?.id);
    const identifier = textField(properties?.id) || featureUrl;
    const event = textField(properties?.event);
    if (!feature || !properties || !identifier || !event) {
      throw new Error(`NWS active-alert feature ${index} is missing required CAP fields`);
    }
    const description = textField(properties.description);
    const instruction = textField(properties.instruction);
    const sourceUrl = featureUrl.startsWith('https://api.weather.gov/')
      ? featureUrl
      : `${NWS_API}/alerts/${encodeURIComponent(identifier)}`;
    return {
      areaName,
      file: identifier,
      identifier,
      reference: referenceField(properties.references, identifier),
      headline: textField(properties.headline) || event,
      type: event,
      level: textField(properties.severity) || null,
      issuedAt: textField(properties.sent) || textField(properties.effective) || null,
      expiresAt: textField(properties.ends) || textField(properties.expires) || null,
      sourceTimes: {
        issued: textField(properties.sent) || null,
        effective: textField(properties.effective) || null,
        ends: textField(properties.ends) || null,
        expires: textField(properties.expires) || null,
      },
      content: [description, instruction].filter(Boolean).join('\n\n') || null,
      detailAvailable: true,
      sourceUrl,
    };
  });
}

function requireNwsPoint(area: WeatherAlertAreaRow): { latitude: number; longitude: number } {
  if (area.provider !== 'nws' || area.latitude === null || area.longitude === null) {
    throw new Error(`NWS location ${area.area_name} has no trusted coordinates`);
  }
  return { latitude: area.latitude, longitude: area.longitude };
}

export async function fetchNwsAlerts(
  area: WeatherAlertAreaRow,
  deps: WeatherSourceDeps = {},
): Promise<NormalizedWeatherAlert[]> {
  const point = requireNwsPoint(area);
  const raw = await fetchJson(`${NWS_API}/alerts/active?point=${nwsPointId(point.latitude, point.longitude)}`, deps);
  return parseNwsAlerts(raw, area.area_name);
}

function celsius(value: unknown, unit: unknown): string {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return '';
  return String(Math.round(textField(unit).toUpperCase() === 'F' ? ((numeric - 32) * 5) / 9 : numeric));
}

export function parseNwsDailyForecast(raw: unknown, area: WeatherAlertAreaRow, sourceUrl: string): DailyForecast {
  const properties = record(record(raw)?.properties);
  const periods = Array.isArray(properties?.periods) ? properties.periods.map(record) : [];
  const dayIndex = periods.findIndex((period) => period?.isDaytime === true);
  const day = dayIndex >= 0 ? periods[dayIndex] : null;
  const night = dayIndex >= 0 ? periods.slice(dayIndex + 1).find((period) => period?.isDaytime === false) : null;
  if (!properties || !day || !night) throw new Error('NWS forecast has no complete upcoming day/night pair');
  const dayWeather = textField(day.shortForecast);
  const nightWeather = textField(night.shortForecast);
  const highC = celsius(day.temperature, day.temperatureUnit);
  const lowC = celsius(night.temperature, night.temperatureUnit);
  const forecastLocalDate = textField(day.startTime).match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? null;
  if (!dayWeather || !nightWeather || !highC || !lowC || !forecastLocalDate) {
    throw new Error('NWS forecast is missing required weather, temperature, or date fields');
  }
  return {
    areaName: area.area_name,
    sourceProvider: 'nws',
    sourceLocationId: area.source_location_id,
    forecastLocalDate,
    timeZone: area.time_zone || 'America/New_York',
    dayWeather,
    nightWeather,
    highC,
    lowC,
    dayWind: [textField(day.windDirection), textField(day.windSpeed)].filter(Boolean).join(' '),
    nightWind: [textField(night.windDirection), textField(night.windSpeed)].filter(Boolean).join(' '),
    publishedAt: textField(properties.updated) || null,
    sourceUrl,
  };
}

export async function fetchNwsDailyForecast(
  area: WeatherAlertAreaRow,
  deps: WeatherSourceDeps = {},
): Promise<DailyForecast> {
  const point = requireNwsPoint(area);
  const metadata = await fetchNwsPointMetadata(point.latitude, point.longitude, deps);
  return parseNwsDailyForecast(await fetchJson(metadata.forecastUrl, deps), area, metadata.forecastUrl);
}
