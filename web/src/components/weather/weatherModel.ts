import {
  currentWeatherPresentation,
  warningBadgeStyle,
  warningKind,
  warningSeverity,
  weatherKindFromWmo,
} from '../../../../src/extensions/weather-alerts/assets/visuals.mjs';
import { daysBetween, localParts } from '../../../../src/shared/contracts/shared/weather-outlook';
import type {
  WeatherFocusPlace,
  WeatherForecast,
  WeatherPlace,
  WeatherReading,
  WeatherWarning,
} from '../../../../src/shared/contracts/shared/weather-wire';

const HOUR_MS = 3_600_000;
const MIN_FOCUS_SPAN_DEG = 0.2;

export interface ScrubStep {
  at: number | null;
  hourIndex: number;
  chanceIndex: number;
  localHour: number;
  dayOffset: number;
}

export function stepAtHour(nowMs: number, timeZone: string, hourIndex: number): ScrubStep {
  const now = localParts(nowMs, timeZone);
  if (hourIndex <= 0) return { at: null, hourIndex: 0, chanceIndex: 1, localHour: now.hour, dayOffset: 0 };
  const at = Math.floor(nowMs / HOUR_MS) * HOUR_MS + hourIndex * HOUR_MS;
  const { hour, date } = localParts(at, timeZone);
  return { at, hourIndex, chanceIndex: hourIndex, localHour: hour, dayOffset: daysBetween(now.date, date) };
}

export function placeBounds(
  place: Pick<WeatherFocusPlace, 'latitude' | 'longitude' | 'towns'>,
): [number, number, number, number] {
  const reach = (distances: number[]) => Math.max(MIN_FOCUS_SPAN_DEG / 2, ...distances);
  const dx = reach(place.towns.map((t) => Math.abs(t.longitude - place.longitude)));
  const dy = reach(place.towns.map((t) => Math.abs(t.latitude - place.latitude)));
  return [place.longitude - dx, place.latitude - dy, place.longitude + dx, place.latitude + dy];
}

export function warningsAt(warnings: readonly WeatherWarning[], at: number | null): WeatherWarning[] {
  if (at === null) return [...warnings];
  return warnings.filter(
    (warning) =>
      warning.expiresAt !== null &&
      (warning.issuedAt === null || Date.parse(warning.issuedAt) <= at) &&
      at < Date.parse(warning.expiresAt),
  );
}

export function readingAt(
  place: Pick<WeatherPlace, 'id' | 'current'>,
  forecast: WeatherForecast | undefined,
  step: ScrubStep,
): WeatherReading | null {
  if (step.at === null) return place.current;
  const series = forecast?.places[place.id];
  const temperatureC = series?.temperatureC[step.hourIndex];
  const code = series?.code[step.hourIndex];
  if (temperatureC === null || temperatureC === undefined || code === null || code === undefined) return null;
  return { temperatureC, code, isDay: series?.isDay[step.hourIndex] ?? true };
}

export function chanceAt(forecast: WeatherForecast | undefined, placeId: string, step: ScrubStep): number | null {
  return forecast?.places[placeId]?.precipitationProbability?.[step.chanceIndex] ?? null;
}

export interface MarkerBadge {
  key: string;
  title: string;
  kind: string;
  style: { background: string; color: string; border: string };
}

export interface MarkerModel {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  focus: boolean;
  temperatureC: number | null;
  chance: number | null;
  kind: string;
  riskLabel: string | null;
  badges: MarkerBadge[];
}

export function markerModel(
  place: WeatherPlace,
  reading: WeatherReading | null,
  warnings: readonly WeatherWarning[],
  copy: unknown,
  badgeTitle: (warning: WeatherWarning) => string,
  options: { chance?: number | null; darkGround?: boolean } = {},
): MarkerModel {
  const presentation = currentWeatherPresentation(
    {
      weather: reading ?? undefined,
      alerts: warnings.map((w) => ({ type: w.type, level: w.level, sourceProvider: w.provider, partial: w.partial })),
      provider: warnings[0]?.provider ?? 'china-weather',
    },
    copy as never,
  );
  const riskFirst = place.focus && presentation.label !== null;
  return {
    id: place.id,
    name: place.name,
    latitude: place.latitude,
    longitude: place.longitude,
    focus: place.focus,
    temperatureC: reading?.temperatureC ?? null,
    chance: place.focus ? (options.chance ?? null) : null,
    kind: riskFirst ? presentation.kind : weatherKindFromWmo(reading?.code, reading?.isDay ?? true),
    riskLabel: riskFirst ? presentation.label : null,
    badges: riskFirst
      ? []
      : warnings.map((w, index) => ({
          key: `${w.id}:${index}`,
          title: badgeTitle(w),
          kind: warningKind(w.type ?? ''),
          style: warningBadgeStyle(
            warningSeverity({ provider: w.provider, level: w.level, type: w.type }),
            options.darkGround ?? false,
          ),
        })),
  };
}

export function groupMarkers(
  places: readonly WeatherFocusPlace[],
  forecasts: ReadonlyMap<string, WeatherForecast>,
  step: ScrubStep,
  copy: unknown,
  badgeTitle: (warning: WeatherWarning) => string,
  darkGround = false,
): MarkerModel[] {
  const models: MarkerModel[] = [];
  const seen = new Set<string>();
  for (const focus of places) {
    const forecast = forecasts.get(focus.id);
    for (const place of [focus, ...focus.towns]) {
      if (seen.has(place.id)) continue;
      seen.add(place.id);
      const warnings = warningsAt(place.warnings, step.at);
      const reading = readingAt(place, forecast, step);
      if (reading === null && warnings.length === 0 && !place.focus) continue;
      models.push(
        markerModel(place, reading, warnings, copy, badgeTitle, {
          chance: chanceAt(forecast, place.id, step),
          darkGround,
        }),
      );
    }
  }
  return models;
}
