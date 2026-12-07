export const HOUR_MS = 3_600_000;
const DAY_KEYS = ['today', 'tomorrow', 'dayAfter'] as const;
export type OutlookPeriodKey = (typeof DAY_KEYS)[number];
export const OUTLOOK_PERIOD_KEYS: readonly OutlookPeriodKey[] = DAY_KEYS;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let found = formatters.get(timeZone);
  if (!found) {
    found = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, found);
  }
  return found;
}

export function localParts(ms: number, timeZone: string): { date: string; hour: number; minute: number } {
  const parts = formatter(timeZone).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')),
    minute: Number(get('minute')),
  };
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / (24 * HOUR_MS));
}

export function dayOffsetOfHour(endMs: number, nowMs: number, timeZone: string): number {
  return daysBetween(localParts(nowMs, timeZone).date, localParts(endMs - 1, timeZone).date);
}

export interface RainHour {
  at: number;
  mm: number | null;
  probability: number | null;
}

export interface RainPeriod {
  key: OutlookPeriodKey;
  hours: RainHour[];
  complete: boolean;
  precipitationMm: number | null;
  maxProbability: number | null;
}

function sum(values: Array<number | null>): number | null {
  const known = values.filter((v): v is number => v !== null && Number.isFinite(v));
  return known.length === 0 ? null : Math.round(known.reduce((a, b) => a + b, 0) * 100) / 100;
}

function max(values: Array<number | null>): number | null {
  const known = values.filter((v): v is number => v !== null && Number.isFinite(v));
  return known.length === 0 ? null : Math.max(...known);
}

export function rainPeriods(
  hours: readonly string[],
  mm: ReadonlyArray<number | null>,
  probability: ReadonlyArray<number | null>,
  nowMs: number,
  timeZone: string,
): RainPeriod[] {
  const rows = hours.map((iso, i) => ({ at: Date.parse(iso), mm: mm[i] ?? null, probability: probability[i] ?? null }));
  const lastEnd = rows.length > 0 ? rows[rows.length - 1].at : Number.NEGATIVE_INFINITY;
  return DAY_KEYS.map((key, offset): RainPeriod => {
    const own = rows.filter((row, i) => i > 0 && row.at > nowMs && dayOffsetOfHour(row.at, nowMs, timeZone) === offset);
    const complete = lastEnd > Number.NEGATIVE_INFINITY && dayOffsetOfHour(lastEnd, nowMs, timeZone) > offset;
    const reachesMidnight = own.length > 0 && localParts(own[own.length - 1].at, timeZone).hour === 0;
    const whole = complete || reachesMidnight;
    return {
      key,
      hours: own,
      complete: whole,
      precipitationMm: whole ? sum(own.map((r) => r.mm)) : null,
      maxProbability: whole ? max(own.map((r) => r.probability)) : null,
    };
  });
}

export interface RainWindow {
  startAt: number;
  endAt: number;
  mm: number;
}

export const RAIN_WINDOW_GAP_HOURS = 2;

export function rainWindows(hours: readonly RainHour[]): RainWindow[] {
  const windows: RainWindow[] = [];
  for (const hour of hours) {
    if (hour.mm === null || !(hour.mm > 0)) continue;
    const last = windows[windows.length - 1];
    if (last && hour.at - last.endAt <= (RAIN_WINDOW_GAP_HOURS + 1) * HOUR_MS) {
      last.endAt = hour.at;
      last.mm += hour.mm;
    } else {
      windows.push({ startAt: hour.at - HOUR_MS, endAt: hour.at, mm: hour.mm });
    }
  }
  return windows;
}

export function mainRainWindow(hours: readonly RainHour[]): RainWindow | null {
  return rainWindows(hours).reduce<RainWindow | null>((best, w) => (best === null || w.mm > best.mm ? w : best), null);
}

export type RainConclusion =
  | {
      kind: 'rain';
      period: OutlookPeriodKey;
      fromHour: number;
      toHour: number;
      totalMm: number;
      maxProbability: number | null;
    }
  | { kind: 'dry'; maxProbability: number | null }
  | { kind: 'unknown' };

export function rainConclusion(periods: readonly RainPeriod[], timeZone: string): RainConclusion {
  const known = periods.filter((p) => p.precipitationMm !== null);
  if (known.length === 0) return { kind: 'unknown' };
  for (const period of known) {
    const rainWindow = mainRainWindow(period.hours);
    if (rainWindow === null || !((period.precipitationMm ?? 0) > 0)) continue;
    const end = localParts(rainWindow.endAt, timeZone).hour;
    return {
      kind: 'rain',
      period: period.key,
      fromHour: localParts(rainWindow.startAt, timeZone).hour,
      toHour: end === 0 ? 24 : end,
      totalMm: period.precipitationMm ?? rainWindow.mm,
      maxProbability: period.maxProbability,
    };
  }
  return { kind: 'dry', maxProbability: max(known.map((p) => p.maxProbability)) };
}

export interface NowcastCell {
  endAt: string;
  precipitationMm: number | null;
}

export type NowcastSummary =
  | { kind: 'dry' }
  | {
      kind: 'rain';
      minutesUntil: number;
      startAt: number;
    }
  | { kind: 'unknown' };

export function nowcastSummary(cells: readonly NowcastCell[], nowMs: number): NowcastSummary {
  const known = cells.filter((c) => c.precipitationMm !== null);
  if (known.length === 0) return { kind: 'unknown' };
  const wet = known.find((c) => (c.precipitationMm ?? 0) > 0);
  if (!wet) return { kind: 'dry' };
  const startAt = Date.parse(wet.endAt) - 15 * 60_000;
  return { kind: 'rain', startAt, minutesUntil: Math.max(0, Math.round((startAt - nowMs) / 60_000)) };
}

export type AirBand = 'good' | 'moderate' | 'sensitive' | 'unhealthy';

export function airBand(aqi: number): AirBand {
  const value = Math.round(aqi);
  if (value <= 50) return 'good';
  if (value <= 100) return 'moderate';
  if (value <= 150) return 'sensitive';
  return 'unhealthy';
}

export type AirLevel = AirBand | 'veryUnhealthy' | 'hazardous';

export function airLevel(aqi: number): AirLevel {
  const value = Math.round(aqi);
  if (value > 300) return 'hazardous';
  if (value > 200) return 'veryUnhealthy';
  return airBand(value);
}
