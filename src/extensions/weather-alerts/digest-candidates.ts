import { message } from '../../shared/i18n/messages.js';
import type { WeatherMapLocale } from '../../shared/i18n/weather-map-copy.js';
import { airLevel, type AirLevel } from '../../shared/contracts/shared/weather-outlook.js';
import { weatherKindFromQWeather } from './assets/visuals.mjs';
import type { DigestDay } from './digest-data.js';
import { weatherMapCopy } from './map-copy.js';
import type { WeatherMapPeriod } from './map-types.js';
import { airLevelText, chanceClause, mmText, pushText } from './push-copy.js';
import type { DayRain } from './rain-outlook.js';

export const DIGEST_THRESHOLDS = {
  swingC: 6,
  coldLowC: 5,
  hotHighC: 35,
  aqi: 101,
  uvIndex: 8,
  gustKmh: 39,
  fogVisibilityM: 1000,
  tomorrowRainMm: 10,
} as const;

const UV_DAY_HOURS = { from: 10, to: 16 } as const;

export const DIGEST_CANDIDATE_KINDS = ['warning', 'rain', 'cooling', 'warming', 'air', 'uv', 'wind', 'fog'] as const;
export type DigestCandidateKind = (typeof DIGEST_CANDIDATE_KINDS)[number];
export type DigestCandidateDay = 'today' | 'tomorrow';

export interface DigestCandidate {
  kind: DigestCandidateKind;
  day: DigestCandidateDay;
  facts: Record<string, number | string>;
  numbers: string[];
  sentence: string;
  detail: string | null;
}

export interface DigestCandidateInput {
  warnings: readonly string[];
  today: DigestDay;
  tomorrow: DigestDay | null;
  yesterdayHighC: number | null;
  now: number;
}

export function beaufortForce(kmh: number): number {
  const upper = [1, 6, 12, 20, 29, 39, 50, 62, 75, 89, 103, 118];
  const force = upper.findIndex((limit) => kmh < limit);
  return force < 0 ? 12 : force;
}

const isRainCode = (code: number) => code >= 300 && code < 400;
const THUNDER_CODES = new Set([302, 303, 304]);
const HEAVY_RAIN_CODES = new Set([301, 302, 303, 304, 307, 308, 310, 311, 312, 315, 316, 317, 318, 351]);
const codeOf = (period: WeatherMapPeriod) => Number(period.conditionCode);

function conditionWord(period: WeatherMapPeriod, locale: WeatherMapLocale): string {
  const kind = weatherKindFromQWeather(period.conditionCode, period.key === 'day');
  const wordKind = kind === 'partly-cloudy-night' ? 'partly-cloudy-day' : kind;
  return (weatherMapCopy(locale).conditions as Record<string, string>)[wordKind] ?? period.conditionText;
}

const PERIOD_RAIN_MM = 1;

function maxChance(periods: readonly WeatherMapPeriod[]): number | null {
  const chances = periods.map((p) => p.precipitationProbability).filter((c): c is number => typeof c === 'number');
  return chances.length ? Math.max(...chances) : null;
}

function periodRainFacts(period: WeatherMapPeriod): Record<string, number | string> {
  return {
    ...(typeof period.precipitationMm === 'number' ? { totalMm: mmText(period.precipitationMm) } : {}),
    ...(typeof period.precipitationProbability === 'number' ? { maxProbability: period.precipitationProbability } : {}),
  };
}

function periodRainDetail(
  period: WeatherMapPeriod,
  text: (ref: Parameters<typeof pushText>[0]) => string,
  locale: WeatherMapLocale,
): string | null {
  if (typeof period.precipitationMm !== 'number' || period.precipitationMm <= 0) return null;
  return text(
    message(period.key === 'day' ? 'weatherPush.detail.rainDay' : 'weatherPush.detail.rainNight', {
      mm: mmText(period.precipitationMm),
      chance: chanceClause(period.precipitationProbability ?? null, locale),
    }),
  );
}

const AIR_ORDER: readonly AirLevel[] = ['good', 'moderate', 'sensitive', 'unhealthy', 'veryUnhealthy', 'hazardous'];
const airRank = (aqi: number) => AIR_ORDER.indexOf(airLevel(aqi));

const round = (n: number) => String(Math.round(n));

function numbersOf(facts: Record<string, number | string>): string[] {
  const found = new Set<string>();
  for (const value of Object.values(facts)) {
    for (const match of String(value).match(/\d+(?:\.\d+)?/g) ?? []) found.add(match);
  }
  return [...found];
}

function candidate(
  kind: DigestCandidateKind,
  day: DigestCandidateDay,
  facts: Record<string, number | string>,
  sentence: string,
  detail: string | null,
): DigestCandidate {
  return { kind, day, facts, numbers: numbersOf(facts), sentence, detail };
}

const windowOf = (rain: DigestDay['rain']): DayRain | null => (rain && !('kind' in rain) ? rain : null);

function rainCoversHours(rain: DayRain, from: number, to: number): boolean {
  return rain.from < to && rain.to > from;
}

function extremes(periods: readonly WeatherMapPeriod[]): { high: number | null; low: number | null } {
  if (!periods.length) return { high: null, low: null };
  return { high: Math.max(...periods.map((p) => p.highC)), low: Math.min(...periods.map((p) => p.lowC)) };
}

function middayRain(day: DigestDay): boolean {
  const rain = windowOf(day.rain);
  if (rain) return rainCoversHours(rain, UV_DAY_HOURS.from, UV_DAY_HOURS.to);
  return day.rain === null && day.periods.some((p) => p.key === 'day' && isRainCode(codeOf(p)));
}

export function digestCandidates(input: DigestCandidateInput, locale: WeatherMapLocale): DigestCandidate[] {
  const text = (ref: Parameters<typeof pushText>[0]) => pushText(ref, locale);
  const out: DigestCandidate[] = [];
  const t = DIGEST_THRESHOLDS;
  const { today, tomorrow } = input;

  if (input.warnings.length)
    out.push(candidate('warning', 'today', { warnings: input.warnings.join('、') }, input.warnings.join('、'), null));

  const rain = windowOf(today.rain);
  if (rain) {
    out.push(
      candidate(
        'rain',
        'today',
        {
          fromHour: rain.from,
          toHour: rain.to,
          totalMm: mmText(rain.totalMm),
          ...(rain.maxProbability !== null ? { maxProbability: Math.round(rain.maxProbability) } : {}),
        },
        text(message('weatherPush.pick.rain', { from: String(rain.from), to: String(rain.to) })),
        text(
          message('weatherPush.rainToday', {
            mm: mmText(rain.totalMm),
            chance: chanceClause(rain.maxProbability, locale),
          }),
        ),
      ),
    );
  } else {
    const ahead = today.periods.find(
      (p) => Date.parse(p.endAt) > input.now && (isRainCode(codeOf(p)) || (p.precipitationMm ?? 0) >= PERIOD_RAIN_MM),
    );
    if (ahead)
      out.push(
        candidate(
          'rain',
          'today',
          { period: ahead.key, condition: conditionWord(ahead, locale), ...periodRainFacts(ahead) },
          text(
            message(ahead.key === 'day' ? 'weatherPush.pick.rainDay' : 'weatherPush.pick.rainNight', {
              condition: conditionWord(ahead, locale),
            }),
          ),
          periodRainDetail(ahead, text, locale),
        ),
      );
  }

  const { high: highC, low: lowC } = extremes(today.periods);
  const { yesterdayHighC } = input;
  const swing = highC !== null && yesterdayHighC !== null ? Math.round(highC) - Math.round(yesterdayHighC) : null;
  const temperatureDetail =
    highC !== null && yesterdayHighC !== null
      ? text(message('weatherPush.detail.temperature', { high: round(highC), yesterday: round(yesterdayHighC) }))
      : null;
  const coldToday = lowC !== null && Math.round(lowC) <= t.coldLowC;
  if (swing !== null && swing <= -t.swingC)
    out.push(
      candidate(
        'cooling',
        'today',
        {
          colderBy: -swing,
          highToday: round(highC!),
          highYesterday: round(yesterdayHighC!),
          ...(lowC !== null ? { lowToday: round(lowC) } : {}),
        },
        text(message('weatherPush.pick.cooling', { delta: String(-swing) })),
        temperatureDetail,
      ),
    );
  else if (coldToday)
    out.push(
      candidate(
        'cooling',
        'today',
        { lowToday: round(lowC!), ...(highC !== null ? { highToday: round(highC) } : {}) },
        text(message('weatherPush.pick.cold', { low: round(lowC!) })),
        text(message('weatherPush.detail.low', { low: round(lowC!) })),
      ),
    );

  const hotToday = highC !== null && Math.round(highC) >= t.hotHighC;
  if (hotToday)
    out.push(
      candidate(
        'warming',
        'today',
        { highToday: round(highC!), ...(yesterdayHighC !== null ? { highYesterday: round(yesterdayHighC) } : {}) },
        text(message('weatherPush.pick.heat', { high: round(highC!) })),
        temperatureDetail,
      ),
    );
  else if (swing !== null && swing >= t.swingC)
    out.push(
      candidate(
        'warming',
        'today',
        { warmerBy: swing, highToday: round(highC!), highYesterday: round(yesterdayHighC!) },
        text(message('weatherPush.pick.warming', { delta: String(swing) })),
        temperatureDetail,
      ),
    );

  const airToday = today.aqi !== null && Math.round(today.aqi) >= t.aqi;
  if (airToday) {
    const level = airLevelText(airLevel(today.aqi!), locale);
    out.push(
      candidate(
        'air',
        'today',
        { aqi: round(today.aqi!), level },
        text(message('weatherPush.pick.air', { level })),
        null,
      ),
    );
  }

  const uv = today.signals?.uvIndexMax ?? null;
  const uvToday = uv !== null && uv >= t.uvIndex && !middayRain(today);
  if (uvToday)
    out.push(
      candidate(
        'uv',
        'today',
        { uvIndexMax: round(uv) },
        text(message('weatherPush.pick.uv', {})),
        text(message('weatherPush.detail.uv', { uv: round(uv) })),
      ),
    );

  const gust = today.signals?.gustMaxKmh ?? null;
  const windToday = gust !== null && gust >= t.gustKmh ? beaufortForce(gust) : 0;
  if (windToday) {
    const force = String(windToday);
    out.push(
      candidate(
        'wind',
        'today',
        { gustForce: force, gustKmh: round(gust!) },
        text(message('weatherPush.pick.wind', { force })),
        text(message('weatherPush.detail.wind', { kmh: round(gust!) })),
      ),
    );
  }

  const visibility = today.signals?.morningVisibilityMinM ?? null;
  const fogToday = visibility !== null && visibility < t.fogVisibilityM;
  if (fogToday) {
    const km = String(Math.max(0.1, Math.round(visibility / 100) / 10));
    out.push(
      candidate(
        'fog',
        'today',
        { visibilityKm: km, fromHour: 6, toHour: 10 },
        text(message('weatherPush.pick.fog', {})),
        text(message('weatherPush.detail.fog', { km })),
      ),
    );
  }

  if (!tomorrow) return out;

  const next = windowOf(tomorrow.rain);
  const thunder = tomorrow.periods.some((p) => THUNDER_CODES.has(codeOf(p)));
  if (next && (next.totalMm >= t.tomorrowRainMm || thunder) && (thunder || !rain || next.totalMm > rain.totalMm))
    out.push(
      candidate(
        'rain',
        'tomorrow',
        {
          fromHour: next.from,
          toHour: next.to,
          totalMm: mmText(next.totalMm),
          ...(next.maxProbability !== null ? { maxProbability: Math.round(next.maxProbability) } : {}),
        },
        text(
          message(thunder ? 'weatherPush.pick.stormTomorrow' : 'weatherPush.pick.rainTomorrow', {
            from: String(next.from),
            to: String(next.to),
          }),
        ),
        text(
          message('weatherPush.detail.rainTomorrow', {
            mm: mmText(next.totalMm),
            chance: chanceClause(next.maxProbability, locale),
          }),
        ),
      ),
    );
  else if (!next) {
    const periodTotal = tomorrow.periods.reduce((sum, p) => sum + (p.precipitationMm ?? 0), 0);
    const heavy =
      tomorrow.periods.find((p) => HEAVY_RAIN_CODES.has(codeOf(p))) ??
      (periodTotal >= t.tomorrowRainMm
        ? tomorrow.periods.reduce((a, b) => ((b.precipitationMm ?? 0) > (a.precipitationMm ?? 0) ? b : a))
        : undefined);
    if (heavy && (thunder || !rain || periodTotal > rain.totalMm))
      out.push(
        candidate(
          'rain',
          'tomorrow',
          {
            period: heavy.key,
            condition: conditionWord(heavy, locale),
            ...(periodTotal > 0 ? { totalMm: mmText(periodTotal) } : {}),
          },
          text(message('weatherPush.pick.rainPeriodTomorrow', { condition: conditionWord(heavy, locale) })),
          periodTotal > 0
            ? text(
                message('weatherPush.detail.rainTomorrow', {
                  mm: mmText(periodTotal),
                  chance: chanceClause(maxChance(tomorrow.periods), locale),
                }),
              )
            : null,
        ),
      );
  }

  const { high: nextHigh, low: nextLow } = extremes(tomorrow.periods);
  const nextSwing = nextHigh !== null && highC !== null ? Math.round(nextHigh) - Math.round(highC) : null;
  const nextTemperatureDetail =
    nextHigh !== null && highC !== null
      ? text(message('weatherPush.detail.temperatureTomorrow', { high: round(nextHigh), today: round(highC) }))
      : null;
  if (nextSwing !== null && nextSwing <= -t.swingC)
    out.push(
      candidate(
        'cooling',
        'tomorrow',
        { colderBy: -nextSwing, highTomorrow: round(nextHigh!), highToday: round(highC!) },
        text(message('weatherPush.pick.coolingTomorrow', { delta: String(-nextSwing) })),
        nextTemperatureDetail,
      ),
    );
  else if (
    nextLow !== null &&
    Math.round(nextLow) <= t.coldLowC &&
    !(coldToday && Math.round(nextLow) >= Math.round(lowC!))
  )
    out.push(
      candidate(
        'cooling',
        'tomorrow',
        { lowTomorrow: round(nextLow) },
        text(message('weatherPush.pick.coldTomorrow', { low: round(nextLow) })),
        text(message('weatherPush.detail.lowTomorrow', { low: round(nextLow) })),
      ),
    );

  if (
    nextHigh !== null &&
    Math.round(nextHigh) >= t.hotHighC &&
    !(hotToday && Math.round(nextHigh) <= Math.round(highC!))
  )
    out.push(
      candidate(
        'warming',
        'tomorrow',
        { highTomorrow: round(nextHigh), ...(highC !== null ? { highToday: round(highC) } : {}) },
        text(message('weatherPush.pick.heatTomorrow', { high: round(nextHigh) })),
        nextTemperatureDetail,
      ),
    );
  else if (nextSwing !== null && nextSwing >= t.swingC)
    out.push(
      candidate(
        'warming',
        'tomorrow',
        { warmerBy: nextSwing, highTomorrow: round(nextHigh!), highToday: round(highC!) },
        text(message('weatherPush.pick.warmingTomorrow', { delta: String(nextSwing) })),
        nextTemperatureDetail,
      ),
    );

  if (
    tomorrow.aqi !== null &&
    Math.round(tomorrow.aqi) >= t.aqi &&
    (!airToday || airRank(tomorrow.aqi) > airRank(today.aqi!))
  ) {
    const level = airLevelText(airLevel(tomorrow.aqi), locale);
    out.push(
      candidate(
        'air',
        'tomorrow',
        { aqi: round(tomorrow.aqi), level },
        text(message('weatherPush.pick.airTomorrow', { level })),
        text(message('weatherPush.detail.airTomorrow', { aqi: round(tomorrow.aqi) })),
      ),
    );
  }

  const nextUv = tomorrow.signals?.uvIndexMax ?? null;
  if (nextUv !== null && nextUv >= t.uvIndex && !uvToday && !middayRain(tomorrow))
    out.push(
      candidate(
        'uv',
        'tomorrow',
        { uvIndexMax: round(nextUv) },
        text(message('weatherPush.pick.uvTomorrow', {})),
        text(message('weatherPush.detail.uvTomorrow', { uv: round(nextUv) })),
      ),
    );

  const nextGust = tomorrow.signals?.gustMaxKmh ?? null;
  if (nextGust !== null && nextGust >= t.gustKmh && beaufortForce(nextGust) > windToday) {
    const force = String(beaufortForce(nextGust));
    out.push(
      candidate(
        'wind',
        'tomorrow',
        { gustForce: force, gustKmh: round(nextGust) },
        text(message('weatherPush.pick.windTomorrow', { force })),
        text(message('weatherPush.detail.windTomorrow', { kmh: round(nextGust) })),
      ),
    );
  }

  const nextVisibility = tomorrow.signals?.morningVisibilityMinM ?? null;
  if (nextVisibility !== null && nextVisibility < t.fogVisibilityM && !fogToday) {
    const km = String(Math.max(0.1, Math.round(nextVisibility / 100) / 10));
    out.push(
      candidate(
        'fog',
        'tomorrow',
        { visibilityKm: km, fromHour: 6, toHour: 10 },
        text(message('weatherPush.pick.fogTomorrow', {})),
        text(message('weatherPush.detail.fogTomorrow', { km })),
      ),
    );
  }
  return out;
}
