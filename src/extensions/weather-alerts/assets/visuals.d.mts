import type { weatherMapResources } from '../../../shared/i18n/weather-map-copy.js';
type WeatherCopy = (typeof weatherMapResources)['zh-CN']['translation']['weatherMap'];
export function warningSeverity(
  input: { provider: string; level: string | null; type?: string | null },
  copy?: WeatherCopy,
): {
  rank: number | null;
  label: string;
  color: string;
  ink: string;
  state: string;
  notifyNearby: boolean;
};

export function warningBadgeStyle(
  severity: ReturnType<typeof warningSeverity>,
  darkBackground?: boolean,
): {
  background: string;
  color: string;
  border: string;
};

export function warningKind(type?: string): string;

export function currentWeatherPresentation(
  input: {
    weather?: { code: number; isDay: boolean };
    alerts: ReadonlyArray<{
      type: string | null;
      level: string | null;
      sourceProvider?: string;
      partial?: boolean;
    }>;
    provider: string;
    partial?: boolean;
  },
  copy?: WeatherCopy,
): { kind: string; label: string | null };

export function weatherCoverageZoom<T extends { alerts: Array<{ identifier?: string; file: string }> }>(
  places: T[],
  zoom: number,
  project: (place: T) => { x: number; y: number },
): number;

export function weatherSvg(kind: string, mono?: boolean): string;

export function weatherKindFromWmo(code: number | null | undefined, isDay: boolean): string;

export function weatherKindFromQWeather(code: string, isDay: boolean): string;

export function airBadgeStyle(band: 'good' | 'moderate' | 'sensitive' | 'unhealthy'): {
  background: string;
  color: string;
};
