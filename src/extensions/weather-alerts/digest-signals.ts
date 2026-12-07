import { localParts } from '../../shared/contracts/shared/weather-outlook.js';
import type { PlaceHourly } from './place-forecast.js';

export const FOG_HOURS = { from: 6, to: 10 } as const;

export interface DigestSignals {
  uvIndexMax: number | null;
  gustMaxKmh: number | null;
  morningVisibilityMinM: number | null;
}

function extreme(values: Array<number | null>, pick: (a: number, b: number) => number): number | null {
  const present = values.filter((v): v is number => v !== null);
  return present.length ? present.reduce((a, b) => pick(a, b)) : null;
}

export function signalsForDate(forecast: PlaceHourly, date: string, timeZone: string): DigestSignals | null {
  const uv: Array<number | null> = [];
  const gust: Array<number | null> = [];
  const morning: Array<number | null> = [];
  forecast.hours.forEach((instant, i) => {
    const start = localParts(Date.parse(instant) - 3_600_000, timeZone);
    if (start.date !== date) return;
    uv.push(forecast.uvIndex[i]);
    gust.push(forecast.gustKmh[i]);
    if (start.hour >= FOG_HOURS.from && start.hour < FOG_HOURS.to) morning.push(forecast.visibilityM[i]);
  });
  const signals = {
    uvIndexMax: extreme(uv, Math.max),
    gustMaxKmh: extreme(gust, Math.max),
    morningVisibilityMinM: extreme(morning, Math.min),
  };
  return Object.values(signals).every((v) => v === null) ? null : signals;
}
