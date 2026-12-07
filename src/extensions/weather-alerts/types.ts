export interface WeatherAlertMonitorRow {
  agent_group_id: string;
  session_id: string | null;
  notify_user_id: string | null;
  enabled: number;
  daily_hour_local: number;
  outage_after_minutes: number;
  last_success_at: string | null;
  failure_started_at: string | null;
  outage_notified_at: string | null;
  last_daily_date: string | null;
  created_at: string;
  updated_at: string;
}

export interface WeatherAlertAreaRow {
  agent_group_id: string;
  area_name: string;
  source_location_id: string;
  provider: WeatherAlertProvider;
  latitude: number | null;
  longitude: number | null;
  time_zone: string | null;
  provider_config_json: string;
  created_at: string;
}

export interface WeatherAlertSubscriptionRow extends WeatherAlertAreaRow {
  subscription_id: number;
  location_id: number;
}

export type WeatherAlertProvider =
  'china-weather' | 'nws' | 'met-malaysia' | 'jma' | 'kma-web' | 'meteoalarm' | 'msc' | 'mss' | 'open-meteo';

export type WeatherAlertCapability = 'official' | 'forecast-only';

export interface WeatherProviderConfig {
  matchTerms?: string[];
  forecastAreaCode?: string;
  geocode?: string;
  nearbyRadiusKm?: number;
}

export interface WeatherAlertLocationInput {
  areaName: string;
  provider: WeatherAlertProvider;
  sourceLocationId: string;
  latitude?: number | null;
  longitude?: number | null;
  timeZone?: string | null;
  providerConfig?: WeatherProviderConfig;
}

export interface WeatherAlertMonitor extends WeatherAlertMonitorRow {
  areas: WeatherAlertSubscriptionRow[];
}

export interface OfficialAlertListItem {
  areaName: string;
  file: string;
  identifier: string;
  reference: string;
  headline: string;
  latitude?: number | null;
  longitude?: number | null;
}

export interface NormalizedWeatherAlert extends OfficialAlertListItem {
  sourceProvider?: 'qweather';
  type: string | null;
  level: string | null;
  issuedAt: string | null;
  expiresAt: string | null;
  content: string | null;
  detailAvailable: boolean;
  sourceUrl: string;
  coverage?: 'local' | 'nearby';
  distanceKm?: number | null;
  notificationSent?: boolean;
  geometry?: WeatherAlertGeometry;
  sourceTimes?: WeatherAlertSourceTimes;
}

export interface WeatherAlertSourceTimes {
  issued?: string | null;
  effective?: string | null;
  ends?: string | null;
  expires?: string | null;
}

export type WeatherAlertFeed = 'primary' | 'backup';

export type WeatherAlertGeometry =
  { type: 'Polygon'; coordinates: number[][][] } | { type: 'MultiPolygon'; coordinates: number[][][][] };

export interface WeatherAlertAreaState {
  alerts: NormalizedWeatherAlert[];
  observedAt: string;
}

export type WeatherAlertTransitionKind = 'issued' | 'updated' | 'cleared';

export interface WeatherAlertTransition {
  areaName: string;
  kind: WeatherAlertTransitionKind;
  current: NormalizedWeatherAlert | null;
  previous: NormalizedWeatherAlert | null;
  detectedAt: string;
}

export interface DailyForecast {
  areaName: string;
  sourceProvider: WeatherAlertProvider;
  sourceLocationId: string;
  forecastLocalDate: string | null;
  timeZone: string;
  dayWeather: string;
  nightWeather: string;
  highC: string;
  lowC: string;
  dayWind: string;
  nightWind: string;
  publishedAt: string | null;
  sourceUrl: string;
}
