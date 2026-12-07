import type { WeatherAlertAreaRow, WeatherProviderConfig } from './types.js';

function cleanTerms(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value.filter((item): item is string => typeof item === 'string').map((item) => item.trim().slice(0, 120)),
    ),
  ]
    .filter(Boolean)
    .slice(0, 12);
}

export function parseWeatherProviderConfig(
  area: Pick<WeatherAlertAreaRow, 'provider_config_json'>,
): WeatherProviderConfig {
  let value: unknown;
  try {
    value = JSON.parse(area.provider_config_json);
  } catch (err) {
    throw new Error('weather provider configuration is not valid JSON', { cause: err });
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('weather provider configuration is not an object');
  }
  const record = value as Record<string, unknown>;
  const matchTerms = cleanTerms(record.matchTerms);
  const forecastAreaCode = typeof record.forecastAreaCode === 'string' ? record.forecastAreaCode.trim() : '';
  const geocode = typeof record.geocode === 'string' ? record.geocode.trim() : '';
  const nearbyRadiusKm =
    typeof record.nearbyRadiusKm === 'number' &&
    Number.isFinite(record.nearbyRadiusKm) &&
    record.nearbyRadiusKm >= 1 &&
    record.nearbyRadiusKm <= 100
      ? record.nearbyRadiusKm
      : null;
  return {
    ...(matchTerms.length > 0 ? { matchTerms } : {}),
    ...(forecastAreaCode ? { forecastAreaCode } : {}),
    ...(geocode ? { geocode } : {}),
    ...(nearbyRadiusKm !== null ? { nearbyRadiusKm } : {}),
  };
}

export function normalizeWeatherProviderConfig(value: WeatherProviderConfig | undefined): WeatherProviderConfig {
  return parseWeatherProviderConfig({ provider_config_json: JSON.stringify(value ?? {}) });
}

export function matchesConfiguredTerms(text: string, terms: readonly string[]): boolean {
  const normalized = text.toLocaleLowerCase();
  return terms.some((term) => normalized.includes(term.toLocaleLowerCase()));
}
