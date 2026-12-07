import type { DailyForecast, WeatherAlertAreaRow } from './types.js';
import type { WeatherSourceDeps } from './sources.js';

const API_URL = 'https://api.open-meteo.com/v1/forecast';
const HTTP_TIMEOUT_MS = 5_000;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function numberArray(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((item): item is number => typeof item === 'number') : [];
}

function point(area: WeatherAlertAreaRow): { latitude: number; longitude: number } {
  if (area.latitude === null || area.longitude === null) {
    throw new Error(`coordinate forecast location ${area.area_name} has no trusted coordinates`);
  }
  return { latitude: area.latitude, longitude: area.longitude };
}

function weatherCodeName(code: number): string {
  if (code === 0) return 'Clear sky';
  if (code === 1) return 'Mainly clear';
  if (code === 2) return 'Partly cloudy';
  if (code === 3) return 'Overcast';
  if ([45, 48].includes(code)) return 'Fog';
  if ([51, 53, 55, 56, 57].includes(code)) return 'Drizzle';
  if ([61, 63, 65, 66, 67].includes(code)) return 'Rain';
  if ([71, 73, 75, 77].includes(code)) return 'Snow';
  if ([80, 81, 82].includes(code)) return 'Rain showers';
  if ([85, 86].includes(code)) return 'Snow showers';
  if (code === 95) return 'Thunderstorm';
  if ([96, 99].includes(code)) return 'Thunderstorm with hail';
  return `Weather code ${code}`;
}

function compass(degrees: number): string {
  if (!Number.isFinite(degrees)) return '';
  const labels = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return labels[Math.round((((degrees % 360) + 360) % 360) / 45) % labels.length] ?? '';
}

export function parseOpenMeteoDailyForecast(raw: unknown, area: WeatherAlertAreaRow, sourceUrl: string): DailyForecast {
  const root = record(raw);
  const daily = record(root?.daily);
  const dates = stringArray(daily?.time);
  const weatherCodes = numberArray(daily?.weather_code);
  const highs = numberArray(daily?.temperature_2m_max);
  const lows = numberArray(daily?.temperature_2m_min);
  const windSpeeds = numberArray(daily?.wind_speed_10m_max);
  const windDirections = numberArray(daily?.wind_direction_10m_dominant);
  const timeZone = typeof root?.timezone === 'string' ? root.timezone : '';
  if (
    !daily ||
    !dates[0] ||
    weatherCodes[0] === undefined ||
    highs[0] === undefined ||
    lows[0] === undefined ||
    !timeZone
  ) {
    throw new Error('Open-Meteo forecast is missing required daily fields');
  }
  const weather = weatherCodeName(weatherCodes[0]);
  const wind = [compass(windDirections[0] ?? Number.NaN), windSpeeds[0] === undefined ? '' : `${windSpeeds[0]} km/h`]
    .filter(Boolean)
    .join(' ');
  return {
    areaName: area.area_name,
    sourceProvider: 'open-meteo',
    sourceLocationId: area.source_location_id,
    forecastLocalDate: dates[0],
    timeZone,
    dayWeather: weather,
    nightWeather: weather,
    highC: String(Math.round(highs[0])),
    lowC: String(Math.round(lows[0])),
    dayWind: wind,
    nightWind: wind,
    publishedAt: null,
    sourceUrl,
  };
}

export async function fetchOpenMeteoDailyForecast(
  area: WeatherAlertAreaRow,
  deps: WeatherSourceDeps = {},
): Promise<DailyForecast> {
  const coordinates = point(area);
  const url = new URL(API_URL);
  url.searchParams.set('latitude', String(coordinates.latitude));
  url.searchParams.set('longitude', String(coordinates.longitude));
  url.searchParams.set(
    'daily',
    'weather_code,temperature_2m_max,temperature_2m_min,wind_speed_10m_max,wind_direction_10m_dominant',
  );
  url.searchParams.set('timezone', 'auto');
  url.searchParams.set('forecast_days', '2');
  const response = await (deps.fetchHttp ?? fetch)(url, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Open-Meteo returned HTTP ${response.status}`);
  return parseOpenMeteoDailyForecast(await response.json(), area, url.toString());
}
