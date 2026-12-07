export interface WeatherWarning {
  id: string;
  type: string | null;
  level: string | null;
  headline: string;
  provider: string;
  issuedAt: string | null;
  expiresAt: string | null;
  url: string;
  partial: boolean;
}

export interface WeatherReading {
  temperatureC: number;
  code: number;
  isDay: boolean;
}

export interface WeatherPlace {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  focus: boolean;
  current: WeatherReading | null;
  warnings: WeatherWarning[];
}

export interface WeatherPeriod {
  key: 'day' | 'night';
  startAt: string;
  endAt: string;
  lowC: number;
  highC: number;
  conditionCode: string;
  conditionText: string;
}

export interface WeatherFocusPlace extends WeatherPlace {
  timeZone: string;
  today: WeatherPeriod[];
  digestLines: string[];
  towns: WeatherPlace[];
}

export interface WeatherGroup {
  id: string;
  bounds: [number, number, number, number];
  places: WeatherFocusPlace[];
}

export interface WeatherOverview {
  generatedAt: string;
  mapboxToken: string | null;
  groups: WeatherGroup[];
}

export interface WeatherHourlySeries {
  temperatureC: Array<number | null>;
  code: Array<number | null>;
  isDay: boolean[];
  precipitationMm?: Array<number | null>;
  precipitationProbability?: Array<number | null>;
}

export interface WeatherForecast {
  location: string;
  hours: string[];
  places: Record<string, WeatherHourlySeries>;
}

export interface WeatherOutlookDay {
  date: string;
  code: number | null;
  lowC: number | null;
  highC: number | null;
  precipitationMm: number | null;
  precipitationProbability: number | null;
}

export interface WeatherOutlookPeriod {
  key: 'today' | 'tomorrow' | 'dayAfter';
  precipitationMm: number | null;
  maxProbability: number | null;
}

export interface WeatherNowcast {
  stepMinutes: number;
  interpolated: true;
  cells: Array<{ endAt: string; precipitationMm: number | null }>;
}

export interface WeatherAir {
  standard: 'us-aqi';
  modelled: true;
  current: {
    time: string;
    usAqi: number | null;
    pm2_5: number | null;
    pm10: number | null;
    ozone: number | null;
    nitrogenDioxide: number | null;
  };
  hourly: { startAt: string; usAqi: Array<number | null> };
  periods: Record<WeatherOutlookPeriod['key'], number | null>;
}

export interface WeatherOutlook {
  location: string;
  generatedAt: string;
  timeZone: string;
  days: WeatherOutlookDay[] | null;
  periods: WeatherOutlookPeriod[] | null;
  nowcast: WeatherNowcast | null;
  air: WeatherAir | null;
}

export type WeatherEndReason = 'cleared' | 'replaced' | 'source-switched' | 'registration-changed';

export interface WeatherHistoryRow {
  place: string;
  headline: string;
  type: string | null;
  level: string | null;
  url: string;
  startedAt: string;
  endedAt: string | null;
  endReason: WeatherEndReason | null;
}

export interface WeatherHistory {
  days: number;
  alerts: WeatherHistoryRow[];
}
