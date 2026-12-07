import { fetchJmaDailyForecast, fetchJmaWarnings } from './jma-source.js';
import { fetchKmaWarnings } from './kma-source.js';
import { fetchMalaysiaDailyForecast, fetchMalaysiaWarnings } from './malaysia-source.js';
import { fetchMeteoAlarmWarnings } from './meteoalarm-source.js';
import { fetchNwsAlerts, fetchNwsPointMetadata, nwsPointId } from './nws-source.js';
import { fetchOpenMeteoDailyForecast } from './open-meteo-source.js';
import { fetchMscWarnings } from './msc-source.js';
import { fetchMssWarnings } from './mss-source.js';
import { normalizeWeatherProviderConfig } from './provider-config.js';
import type { WeatherSourceDeps } from './sources.js';
import type {
  NormalizedWeatherAlert,
  WeatherAlertAreaRow,
  WeatherAlertCapability,
  WeatherAlertLocationInput,
  WeatherAlertProvider,
} from './types.js';

export const WEATHER_PROVIDERS: readonly WeatherAlertProvider[] = [
  'china-weather',
  'nws',
  'met-malaysia',
  'jma',
  'kma-web',
  'meteoalarm',
  'msc',
  'mss',
  'open-meteo',
];

export function isWeatherProvider(value: unknown): value is WeatherAlertProvider {
  return typeof value === 'string' && WEATHER_PROVIDERS.includes(value as WeatherAlertProvider);
}

export function weatherAlertCapability(provider: WeatherAlertProvider): WeatherAlertCapability {
  return provider === 'open-meteo' ? 'forecast-only' : 'official';
}

export function areaForValidation(input: WeatherAlertLocationInput): WeatherAlertAreaRow {
  return {
    agent_group_id: 'weather-validation',
    area_name: input.areaName,
    source_location_id: input.sourceLocationId,
    provider: input.provider,
    latitude: input.latitude ?? null,
    longitude: input.longitude ?? null,
    time_zone: input.timeZone ?? null,
    provider_config_json: JSON.stringify(normalizeWeatherProviderConfig(input.providerConfig)),
    created_at: new Date().toISOString(),
  };
}

function requireCoordinates(input: WeatherAlertLocationInput): { latitude: number; longitude: number } {
  const latitude = input.latitude;
  const longitude = input.longitude;
  if (typeof latitude !== 'number' || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    throw new Error('latitude must be a number between -90 and 90');
  }
  if (typeof longitude !== 'number' || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new Error('longitude must be a number between -180 and 180');
  }
  return { latitude, longitude };
}

export async function validateWeatherLocation(
  input: WeatherAlertLocationInput,
  deps: WeatherSourceDeps = {},
): Promise<WeatherAlertLocationInput> {
  const providerConfig = normalizeWeatherProviderConfig(input.providerConfig);
  if (input.provider === 'china-weather') throw new Error('China Weather registration uses the station-code validator');
  if (input.provider === 'nws') {
    const coordinates = requireCoordinates(input);
    const metadata = await fetchNwsPointMetadata(coordinates.latitude, coordinates.longitude, deps);
    return {
      ...input,
      ...coordinates,
      sourceLocationId: nwsPointId(coordinates.latitude, coordinates.longitude),
      timeZone: metadata.timeZone,
      providerConfig,
    };
  }
  if (input.provider === 'met-malaysia') {
    const coordinates = requireCoordinates(input);
    if (!/^[A-Za-z]{2}\d{3}$/.test(input.sourceLocationId)) {
      throw new Error('MET Malaysia sourceLocationId must be an official location id such as St003');
    }
    if (!providerConfig.matchTerms?.length) {
      throw new Error('MET Malaysia registration requires official English/Malay warning match terms');
    }
    const normalized = { ...input, ...coordinates, timeZone: 'Asia/Kuala_Lumpur', providerConfig };
    const area = areaForValidation(normalized);
    await Promise.all([fetchMalaysiaWarnings(area, deps), fetchMalaysiaDailyForecast(area, deps)]);
    return normalized;
  }
  if (input.provider === 'jma') {
    const coordinates = requireCoordinates(input);
    if (!/^\d{6}$/.test(input.sourceLocationId)) {
      throw new Error('JMA sourceLocationId must be a six-digit forecast office code');
    }
    if (providerConfig.forecastAreaCode && !/^\d{6,7}$/.test(providerConfig.forecastAreaCode)) {
      throw new Error('JMA forecastAreaCode must be a six- or seven-digit official area code');
    }
    const normalized = { ...input, ...coordinates, timeZone: 'Asia/Tokyo', providerConfig };
    const area = areaForValidation(normalized);
    await Promise.all([fetchJmaWarnings(area, deps), fetchJmaDailyForecast(area, deps)]);
    return normalized;
  }
  if (input.provider === 'kma-web') {
    const coordinates = requireCoordinates(input);
    if (!input.sourceLocationId.trim()) throw new Error('KMA registration requires an official Korean area term');
    const normalized = {
      ...input,
      ...coordinates,
      timeZone: 'Asia/Seoul',
      providerConfig: {
        ...providerConfig,
        matchTerms: providerConfig.matchTerms?.length ? providerConfig.matchTerms : [input.sourceLocationId],
      },
    };
    const area = areaForValidation(normalized);
    await Promise.all([fetchKmaWarnings(area, deps), fetchOpenMeteoDailyForecast(area, deps)]);
    return normalized;
  }
  if (input.provider === 'meteoalarm') {
    const coordinates = requireCoordinates(input);
    if (!/^[a-z][a-z-]{1,50}$/.test(input.sourceLocationId)) {
      throw new Error('MeteoAlarm sourceLocationId must be an official country feed slug');
    }
    const normalized = { ...input, ...coordinates, providerConfig };
    const area = areaForValidation(normalized);
    const [, forecast] = await Promise.all([
      fetchMeteoAlarmWarnings(area, deps),
      fetchOpenMeteoDailyForecast(area, deps),
    ]);
    return { ...normalized, timeZone: forecast.timeZone };
  }
  if (input.provider === 'msc' || input.provider === 'mss') {
    const coordinates = requireCoordinates(input);
    const normalized = {
      ...input,
      ...coordinates,
      sourceLocationId: input.provider === 'msc' ? 'CA' : 'SG',
      providerConfig,
    };
    const area = areaForValidation(normalized);
    const [, forecast] = await Promise.all([
      input.provider === 'msc' ? fetchMscWarnings(area, deps) : fetchMssWarnings(area, deps),
      fetchOpenMeteoDailyForecast(area, deps),
    ]);
    return { ...normalized, timeZone: forecast.timeZone };
  }
  const coordinates = requireCoordinates(input);
  const normalized = {
    ...input,
    ...coordinates,
    sourceLocationId: input.sourceLocationId || nwsPointId(coordinates.latitude, coordinates.longitude),
    providerConfig,
  };
  const forecast = await fetchOpenMeteoDailyForecast(areaForValidation(normalized), deps);
  return { ...normalized, timeZone: forecast.timeZone };
}

export async function fetchWeatherProviderAlerts(
  area: WeatherAlertAreaRow,
  deps: WeatherSourceDeps = {},
): Promise<NormalizedWeatherAlert[]> {
  switch (area.provider) {
    case 'msc':
      return fetchMscWarnings(area, deps);
    case 'mss':
      return fetchMssWarnings(area, deps);
    case 'nws':
      return fetchNwsAlerts(area, deps);
    case 'met-malaysia':
      return fetchMalaysiaWarnings(area, deps);
    case 'jma':
      return fetchJmaWarnings(area, deps);
    case 'kma-web':
      return fetchKmaWarnings(area, deps);
    case 'meteoalarm':
      return fetchMeteoAlarmWarnings(area, deps);
    case 'open-meteo':
      return [];
    case 'china-weather':
      throw new Error('China Weather alerts must use the complete-list batch source');
  }
}
