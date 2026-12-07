import { describe, expect, it } from 'vitest';

import {
  airBand,
  mainRainWindow,
  nowcastSummary,
  rainConclusion,
  rainPeriods,
  rainWindows,
  type RainHour,
} from './weather-outlook.js';

const HOUR = 3_600_000;

function grid(
  startIso: string,
  count: number,
  rain: (i: number) => number | null,
  chance: (i: number) => number = () => 0,
) {
  const start = Date.parse(startIso);
  const hours = Array.from({ length: count + 1 }, (_, i) => new Date(start + i * HOUR).toISOString());
  return {
    hours,
    mm: hours.map((_, i) => rain(i)),
    probability: hours.map((_, i) => chance(i)),
    now: start + 20 * 60_000,
  };
}

describe('periods in the place time zone', () => {
  it('takes today as what is left of the local day, then two whole days', () => {
    const g = grid(
      '2026-11-04T02:00:00Z',
      76,
      (i) => (i === 5 ? 1 : 0.1),
      () => 10,
    );
    const [today, tomorrow, dayAfter] = rainPeriods(g.hours, g.mm, g.probability, g.now, 'Asia/Hong_Kong');
    expect(today.hours).toHaveLength(14);
    expect(tomorrow.hours).toHaveLength(24);
    expect(dayAfter.hours).toHaveLength(24);
    expect(today.complete && tomorrow.complete && dayAfter.complete).toBe(true);
    expect(new Date(today.hours.at(-1)!.at).toISOString()).toBe('2026-11-04T16:00:00.000Z');
    expect(new Date(dayAfter.hours.at(-1)!.at).toISOString()).toBe('2026-11-06T16:00:00.000Z');
    expect(today.precipitationMm).toBeCloseTo(1 + 0.1 * 13, 5);
  });

  it('puts the hour that ends at midnight in the day that just finished', () => {
    const g = grid('2026-11-04T02:00:00Z', 76, (i) => (i === 14 ? 4 : 0));
    const [today, tomorrow] = rainPeriods(g.hours, g.mm, g.probability, g.now, 'Asia/Hong_Kong');
    expect(today.precipitationMm).toBe(4);
    expect(tomorrow.precipitationMm).toBe(0);
  });

  it('has 23 hours on the spring clock change and 25 on the autumn one', () => {
    const spring = grid('2026-03-08T05:00:00Z', 76, () => 0);
    const [springToday, springTomorrow, springAfter] = rainPeriods(
      spring.hours,
      spring.mm,
      spring.probability,
      spring.now,
      'America/New_York',
    );
    expect(springToday.hours).toHaveLength(23);
    expect(springTomorrow.hours).toHaveLength(24);
    expect(springAfter.hours).toHaveLength(24);
    expect(springAfter.complete).toBe(true);
    const autumn = grid('2026-11-01T04:00:00Z', 76, () => 0);
    const [autumnToday, autumnTomorrow, autumnAfter] = rainPeriods(
      autumn.hours,
      autumn.mm,
      autumn.probability,
      autumn.now,
      'America/New_York',
    );
    expect(autumnToday.hours).toHaveLength(25);
    expect(autumnTomorrow.hours).toHaveLength(24);
    expect(autumnAfter.hours).toHaveLength(24);
    expect(autumnAfter.complete).toBe(true);
  });

  it('does not report totals for a day the forecast does not cover', () => {
    const g = grid(
      '2026-11-04T02:00:00Z',
      40,
      () => 1,
      () => 50,
    );
    const [, tomorrow, dayAfter] = rainPeriods(g.hours, g.mm, g.probability, g.now, 'Asia/Hong_Kong');
    expect(tomorrow.complete).toBe(true);
    expect(dayAfter.complete).toBe(false);
    expect(dayAfter.precipitationMm).toBeNull();
    expect(dayAfter.maxProbability).toBeNull();
  });
});

const hour = (at: number, mm: number | null): RainHour => ({ at: at * HOUR, mm, probability: null });

describe('rain windows', () => {
  it('names the hours that rain starts and ends, from the hour before the first wet value', () => {
    const windows = rainWindows([hour(15, 0.3), hour(16, 0.5), hour(17, 0)]);
    expect(windows).toEqual([{ startAt: 14 * HOUR, endAt: 16 * HOUR, mm: 0.8 }]);
  });

  it('joins stretches with up to two dry hours and splits on more', () => {
    expect(rainWindows([hour(5, 1), hour(8, 1)])).toHaveLength(1);
    expect(rainWindows([hour(5, 1), hour(9, 1)])).toHaveLength(2);
  });

  it('picks the wettest window as the main one and ignores zero rain', () => {
    expect(mainRainWindow([hour(2, 0.1), hour(10, 3), hour(11, 2)])?.startAt).toBe(9 * HOUR);
    expect(mainRainWindow([hour(2, 0), hour(3, null)])).toBeNull();
  });
});

describe('rain conclusion', () => {
  const tz = 'Asia/Hong_Kong';

  it('writes concrete local hours and the whole period total for the first wet period', () => {
    const g = grid(
      '2026-11-04T02:00:00Z',
      76,
      (i) => (i >= 29 && i <= 35 ? 0.2 : 0),
      (i) => (i === 31 ? 84 : 10),
    );
    const periods = rainPeriods(g.hours, g.mm, g.probability, g.now, tz);
    expect(rainConclusion(periods, tz)).toEqual({
      kind: 'rain',
      period: 'tomorrow',
      fromHour: 14,
      toHour: 21,
      totalMm: 1.4,
      maxProbability: 84,
    });
  });

  it('says nothing about rain when the probability is high and the rain is zero', () => {
    const g = grid(
      '2026-11-04T02:00:00Z',
      76,
      () => 0,
      () => 90,
    );
    const conclusion = rainConclusion(rainPeriods(g.hours, g.mm, g.probability, g.now, tz), tz);
    expect(conclusion).toEqual({ kind: 'dry', maxProbability: 90 });
  });

  it('counts only rain above zero, however small', () => {
    const g = grid('2026-11-04T02:00:00Z', 76, (i) => (i === 3 ? 0.01 : 0));
    expect(rainConclusion(rainPeriods(g.hours, g.mm, g.probability, g.now, tz), tz)).toMatchObject({
      kind: 'rain',
      period: 'today',
    });
  });

  it('ends a window at midnight as hour 24', () => {
    const g = grid('2026-11-04T02:00:00Z', 76, (i) => (i >= 12 && i <= 14 ? 1 : 0));
    expect(rainConclusion(rainPeriods(g.hours, g.mm, g.probability, g.now, tz), tz)).toMatchObject({
      period: 'today',
      fromHour: 21,
      toHour: 24,
    });
  });

  it('is unknown without any rain value', () => {
    const g = grid('2026-11-04T02:00:00Z', 76, () => null);
    expect(rainConclusion(rainPeriods(g.hours, g.mm, g.probability, g.now, tz), tz)).toEqual({ kind: 'unknown' });
  });
});

describe('next two hours', () => {
  const now = Date.parse('2026-11-04T10:20:00Z');
  const cells = (wetFrom: number | null) =>
    Array.from({ length: 8 }, (_, i) => ({
      endAt: new Date(Date.parse('2026-11-04T10:30:00Z') + i * 15 * 60_000).toISOString(),
      precipitationMm: wetFrom !== null && i >= wetFrom ? 0.4 : 0,
    }));

  it('reports no rain when every quarter hour is dry', () => {
    expect(nowcastSummary(cells(null), now)).toEqual({ kind: 'dry' });
  });

  it('reports when the first wet quarter hour starts', () => {
    expect(nowcastSummary(cells(2), now)).toEqual({
      kind: 'rain',
      startAt: Date.parse('2026-11-04T10:45:00Z'),
      minutesUntil: 25,
    });
  });

  it('reports rain that has already started as zero minutes away', () => {
    expect(nowcastSummary(cells(0), now)).toMatchObject({ kind: 'rain', minutesUntil: 0 });
  });

  it('is unknown without values', () => {
    expect(
      nowcastSummary(
        cells(null).map((c) => ({ ...c, precipitationMm: null })),
        now,
      ),
    ).toEqual({ kind: 'unknown' });
  });
});

describe('air quality bands', () => {
  it.each([
    [0, 'good'],
    [50, 'good'],
    [51, 'moderate'],
    [100, 'moderate'],
    [101, 'sensitive'],
    [150, 'sensitive'],
    [151, 'unhealthy'],
    [320, 'unhealthy'],
  ] as const)('puts an index of %i in %s', (aqi, band) => {
    expect(airBand(aqi)).toBe(band);
  });

  it('rounds before it chooses a band', () => {
    expect(airBand(50.4)).toBe('good');
    expect(airBand(50.6)).toBe('moderate');
  });
});
