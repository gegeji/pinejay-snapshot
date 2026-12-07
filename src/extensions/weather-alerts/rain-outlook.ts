import {
  HOUR_MS,
  localParts,
  mainRainWindow,
  rainPeriods,
  rainWindows,
  type RainHour,
} from '../../shared/contracts/shared/weather-outlook.js';
import type { WeatherMapPlace } from './map-types.js';
import { readPlaceHourly, type ForecastSourceName, type PlaceForecastOptions } from './place-forecast.js';

export interface PlaceRainForecast {
  hours: string[];
  mm: Array<number | null>;
  probability: Array<number | null>;
  source?: ForecastSourceName;
}

export type RainReadOptions = PlaceForecastOptions;

export async function fetchPlaceRain(
  place: WeatherMapPlace,
  options: RainReadOptions = {},
): Promise<PlaceRainForecast> {
  const forecast = await readPlaceHourly(place, options);
  return {
    hours: forecast.hours,
    mm: forecast.precipitationMm,
    probability: forecast.precipitationProbability,
    source: forecast.source,
  };
}

function clockHours(startAt: number, endAt: number, timeZone: string): { from: number; to: number } {
  const end = localParts(endAt, timeZone).hour;
  return { from: localParts(startAt, timeZone).hour, to: end === 0 ? 24 : end };
}

export interface DayRain {
  startAt: number;
  endAt: number;
  from: number;
  to: number;
  totalMm: number;
  maxProbability: number | null;
  peakMm: number;
}

function peakOf(hours: readonly RainHour[], startAt: number, endAt: number): number {
  return hours.filter((h) => h.at > startAt && h.at <= endAt).reduce((best, h) => Math.max(best, h.mm ?? 0), 0);
}

export function dayRain(
  forecast: PlaceRainForecast,
  key: 'today' | 'tomorrow',
  nowMs: number,
  timeZone: string,
): DayRain | { kind: 'dry' } | null {
  const period = rainPeriods(forecast.hours, forecast.mm, forecast.probability, nowMs, timeZone).find(
    (p) => p.key === key,
  );
  if (!period || period.precipitationMm === null) return null;
  const window = mainRainWindow(period.hours);
  if (!window || !(period.precipitationMm > 0)) return { kind: 'dry' };
  return {
    startAt: window.startAt,
    endAt: window.endAt,
    ...clockHours(window.startAt, window.endAt, timeZone),
    totalMm: period.precipitationMm,
    maxProbability: period.maxProbability,
    peakMm: peakOf(period.hours, window.startAt, window.endAt),
  };
}

export const REMINDER_LEAD_HOURS = 3;
export const REMINDER_MIN_MM = 2;
export const REMINDER_MIN_PROBABILITY = 60;
export const REMINDER_HEAVY_MM = 10;
export const SAME_WINDOW_SHIFT_MS = 2 * HOUR_MS;

export interface ReminderWindow {
  startAt: number;
  endAt: number;
  from: number;
  to: number;
  mm: number;
  peakMm: number;
  maxProbability: number | null;
}

export function reminderWindows(forecast: PlaceRainForecast, nowMs: number, timeZone: string): ReminderWindow[] {
  const hours: RainHour[] = forecast.hours
    .map((iso, i) => ({
      at: Date.parse(iso),
      mm: forecast.mm[i] ?? null,
      probability: forecast.probability[i] ?? null,
    }))
    .filter((h, i) => i > 0 && h.at > nowMs && h.at <= nowMs + 24 * HOUR_MS);
  return rainWindows(hours).flatMap((w) => {
    if (w.startAt > nowMs + REMINDER_LEAD_HOURS * HOUR_MS) return [];
    const own = hours.filter((h) => h.at > w.startAt && h.at <= w.endAt);
    const passes = own.some((h) => (h.mm ?? 0) >= REMINDER_MIN_MM && (h.probability ?? 0) >= REMINDER_MIN_PROBABILITY);
    if (!passes) return [];
    const known = own.map((h) => h.probability).filter((p): p is number => p !== null);
    return [
      {
        startAt: w.startAt,
        endAt: w.endAt,
        ...clockHours(w.startAt, w.endAt, timeZone),
        mm: w.mm,
        peakMm: peakOf(own, w.startAt, w.endAt),
        maxProbability: known.length ? Math.max(...known) : null,
      },
    ];
  });
}

export interface RainNoticeWindow {
  kind: 'digest' | 'reminder';
  startAt: number;
  endAt: number;
  peakMm: number;
}

function sameRain(a: Pick<ReminderWindow, 'startAt' | 'endAt'>, b: RainNoticeWindow): boolean {
  return (a.startAt < b.endAt && b.startAt < a.endAt) || Math.abs(a.startAt - b.startAt) <= SAME_WINDOW_SHIFT_MS;
}

export function reminderDecision(
  window: ReminderWindow,
  notices: readonly RainNoticeWindow[],
): 'first' | 'heavier' | null {
  const heavy = window.peakMm >= REMINDER_HEAVY_MM;
  const reminded = notices.filter((n) => n.kind === 'reminder' && sameRain(window, n));
  if (reminded.length) return heavy && reminded.every((n) => n.peakMm < REMINDER_HEAVY_MM) ? 'heavier' : null;
  const told = notices.find((n) => n.kind === 'digest' && sameRain(window, n));
  if (!told) return 'first';
  if (heavy && told.peakMm < REMINDER_HEAVY_MM) return 'heavier';
  return window.startAt <= told.startAt - SAME_WINDOW_SHIFT_MS ? 'first' : null;
}
