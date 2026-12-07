import type { WeatherMapLocale } from '../../shared/i18n/weather-map-copy.js';
import type { DailyForecast, NormalizedWeatherAlert, WeatherAlertAreaRow, WeatherAlertProvider } from './types.js';

export interface WeatherMapPlace {
  id: string;
  name: string;
  fullName: string;
  latitude: number;
  longitude: number;
  province?: string;
  city?: string;
  district?: string;
  focus?: boolean;
  source: string;
  divisionType?: string;
  adminLevel?: string;
  aliases?: string[];
  coordinateKind?: 'place-node' | 'boundary-box-center';
  entityId?: string;
  boundarySource?: string;
}

export interface WeatherNeighborhood {
  focus: WeatherMapPlace;
  places: WeatherMapPlace[];
  unresolved: string[];
}

export interface WeatherMapCurrent {
  temperatureC: number | null;
  code: number;
  time: string;
  isDay: boolean;
}

export interface WeatherMapPeriod {
  key: 'day' | 'night';
  label: string;
  startAt: string;
  endAt: string;
  lowC: number;
  highC: number;
  conditionCode: string;
  conditionText: string;
  hours: number;
  precipitationMm?: number | null;
  precipitationProbability?: number | null;
}

export interface WeatherMapSnapshot {
  schemaVersion: 1;
  templateVersion: string;
  provider: WeatherAlertProvider;
  alertCapability: 'official' | 'forecast-only';
  focus: WeatherMapPlace;
  radiusKm: number;
  observedAt: string;
  timeZone: string;
  mode?: 'current' | 'daily';
  forecastDate?: string;
  forecastProvider?: 'qweather';
  forecast?: DailyForecast;
  places: Array<
    WeatherMapPlace & {
      weather?: WeatherMapCurrent;
      periods?: WeatherMapPeriod[];
      alerts: NormalizedWeatherAlert[];
      weatherAlerts?: Array<NormalizedWeatherAlert & { partial?: boolean }>;
    }
  >;
  alerts: NormalizedWeatherAlert[];
  unresolved: string[];
}

export interface WeatherMapInput {
  locale?: WeatherMapLocale;
  area: WeatherAlertAreaRow;
  alerts: readonly NormalizedWeatherAlert[];
  observedAt: string;
  forecast?: DailyForecast;
  mode?: 'current' | 'daily';
  forecastDate?: string;
}

export interface WeatherMapDailyPeriods {
  forecastDate: string;
  timeZone: string;
  periods: Array<{ key: 'day' | 'night'; start: string; end: string }>;
}

export interface RenderedWeatherMap {
  locale?: WeatherMapLocale;
  filename: string;
  bytes: Buffer;
  cacheKey: string;
  observedAt: string;
  cached: boolean;
  daily?: WeatherMapDailyPeriods;
}
