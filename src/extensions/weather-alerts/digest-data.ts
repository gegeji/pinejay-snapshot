import { log } from '../../shared/log.js';
import { signalsForDate, type DigestSignals } from './digest-signals.js';
import { fetchMapPeriodForecast } from './map-forecast.js';
import { fetchAir } from './map-outlook.js';
import type { WeatherMapPeriod, WeatherMapPlace } from './map-types.js';
import { readPlaceHourly, type ForecastSourceName } from './place-forecast.js';
import { dayRain, type DayRain } from './rain-outlook.js';

export const DIGEST_READ_RETRY = { delaysMs: [2_000, 6_000] as number[] };
export const DIGEST_STALE_MS = 3 * 60 * 60_000;

export const DIGEST_PARTS = ['rain', 'air', 'signals', 'tomorrow'] as const;
export type DigestPart = (typeof DIGEST_PARTS)[number];

export interface DigestDay {
  date: string;
  periods: WeatherMapPeriod[];
  rain: DayRain | { kind: 'dry' } | null;
  aqi: number | null;
  signals: DigestSignals | null;
}

export interface DigestData {
  today: DigestDay;
  tomorrow: DigestDay | null;
  missing: DigestPart[];
  errors: Partial<Record<DigestPart, string>>;
  rainSource: ForecastSourceName | null;
}

export function shiftDate(date: string, days: number): string {
  const at = new Date(`${date}T12:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function readWithRetry<T>(
  label: string,
  read: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  const delays = DIGEST_READ_RETRY.delaysMs;
  let last = '';
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (attempt > 0) await sleep(delays[attempt - 1]);
    try {
      return { ok: true, value: await read() };
      // eslint-disable-next-line no-catch-all/no-catch-all
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
      log.warn('Weather digest read failed', { part: label, attempt: attempt + 1, error: last });
    }
  }
  return { ok: false, error: last };
}

export async function readDigestData(
  focus: WeatherMapPlace,
  timeZone: string,
  date: string,
  now: number,
): Promise<DigestData> {
  const tomorrowDate = shiftDate(date, 1);
  const periods = (await fetchMapPeriodForecast([focus], date, timeZone)).get(focus.id);
  if (!periods?.length) throw new Error('Daily periods missing');
  const [hourly, air, tomorrowPeriods] = await Promise.all([
    readWithRetry('rain', () => readPlaceHourly(focus, { now, maxStaleMs: DIGEST_STALE_MS })),
    readWithRetry('air', () => fetchAir(focus, timeZone, { now })),
    readWithRetry('tomorrow', async () => {
      const found = (await fetchMapPeriodForecast([focus], tomorrowDate, timeZone)).get(focus.id);
      if (!found?.length) throw new Error('Tomorrow periods missing');
      return found;
    }),
  ]);
  const errors: DigestData['errors'] = {};
  const rainForecast = hourly.ok
    ? {
        hours: hourly.value.hours,
        mm: hourly.value.precipitationMm,
        probability: hourly.value.precipitationProbability,
      }
    : null;
  const rainOf = (key: 'today' | 'tomorrow') => (rainForecast ? dayRain(rainForecast, key, now, timeZone) : null);
  const signalsOf = (day: string) => (hourly.ok ? signalsForDate(hourly.value, day, timeZone) : null);
  const todayRain = rainOf('today');
  if (!hourly.ok) {
    errors.rain = hourly.error;
    errors.signals = hourly.error;
  } else {
    if (todayRain === null) errors.rain = 'Hourly rain does not reach the end of today';
    else if (tomorrowPeriods.ok && rainOf('tomorrow') === null)
      errors.rain = 'Hourly rain does not reach the end of tomorrow';
    if (signalsOf(date) === null) errors.signals = `No UV, gust or visibility from ${hourly.value.source} today`;
    else if (tomorrowPeriods.ok && signalsOf(tomorrowDate) === null)
      errors.signals = `No UV, gust or visibility from ${hourly.value.source} tomorrow`;
  }
  const aqiOf = (key: 'today' | 'tomorrow') => (air.ok ? (air.value.periods[key] ?? null) : null);
  if (!air.ok) errors.air = air.error;
  else if (aqiOf('today') === null) errors.air = 'Air quality has no hour left today';
  else if (tomorrowPeriods.ok && aqiOf('tomorrow') === null) errors.air = 'Air quality does not reach tomorrow';
  if (!tomorrowPeriods.ok) errors.tomorrow = tomorrowPeriods.error;
  return {
    today: { date, periods, rain: todayRain, aqi: aqiOf('today'), signals: signalsOf(date) },
    tomorrow: tomorrowPeriods.ok
      ? {
          date: tomorrowDate,
          periods: tomorrowPeriods.value,
          rain: rainOf('tomorrow'),
          aqi: aqiOf('tomorrow'),
          signals: signalsOf(tomorrowDate),
        }
      : null,
    missing: DIGEST_PARTS.filter((part) => errors[part] !== undefined),
    errors,
    rainSource: hourly.ok ? hourly.value.source : null,
  };
}
