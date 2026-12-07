import { describe, expect, it } from 'vitest';

import type { WeatherWarning } from '../../../../src/shared/contracts/shared/weather-wire';
import { chanceAt, markerModel, placeBounds, stepAtHour, warningsAt } from './weatherModel';

function warning(id: string, issuedAt: string | null, expiresAt: string | null): WeatherWarning {
  return { id, type: 'Rain', level: null, headline: id, provider: 'nws', issuedAt, expiresAt, url: '', partial: false };
}

describe('stepAtHour', () => {
  const now = Date.parse('2026-11-03T06:20:00Z');

  it('stands for the current reading at hour zero, with the rain chance of the hour in progress', () => {
    expect(stepAtHour(now, 'UTC', 0)).toEqual({ at: null, hourIndex: 0, chanceIndex: 1, localHour: 6, dayOffset: 0 });
  });

  it('reads the forecast hour after that, with the rain chance of the hour that ends then', () => {
    expect(stepAtHour(now, 'UTC', 21)).toEqual({
      at: Date.parse('2026-11-04T03:00:00Z'),
      hourIndex: 21,
      chanceIndex: 21,
      localHour: 3,
      dayOffset: 1,
    });
  });

  it('counts local days in the place time zone and across a clock change', () => {
    expect(stepAtHour(now, 'Asia/Shanghai', 10)).toMatchObject({ localHour: 0, dayOffset: 1 });
    expect(stepAtHour(Date.parse('2026-11-01T04:20:00Z'), 'America/New_York', 25)).toMatchObject({
      localHour: 0,
      dayOffset: 1,
    });
  });
});

describe('placeBounds', () => {
  const town = (latitude: number, longitude: number) => ({
    id: `${latitude}`,
    name: 't',
    latitude,
    longitude,
    focus: false,
    current: null,
    warnings: [],
  });

  it('centres on the place and holds its towns, however unevenly they lie', () => {
    const [west, south, east, north] = placeBounds({
      latitude: 22,
      longitude: 113,
      towns: [town(22.4, 113.5), town(21.8, 112.7)],
    });
    expect([west, south, east, north].map((v) => Number(v.toFixed(2)))).toEqual([112.5, 21.6, 113.5, 22.4]);
  });

  it('keeps a minimum span for a place without towns', () => {
    const [west, south, east, north] = placeBounds({ latitude: 22, longitude: 113, towns: [] });
    expect(east - west).toBeCloseTo(0.2);
    expect(north - south).toBeCloseTo(0.2);
    expect((east + west) / 2).toBeCloseTo(113);
  });
});

describe('warningsAt', () => {
  const t = (hours: number) => Date.parse('2026-11-03T06:00:00Z') + hours * 3_600_000;
  const iso = (hours: number) => new Date(t(hours)).toISOString();
  const open = warning('open', iso(-2), null);
  const timed = warning('timed', iso(-2), iso(5));
  const later = warning('later', iso(3), iso(8));

  it('keeps everything current at the current step', () => {
    expect(warningsAt([open, timed, later], null).map((w) => w.id)).toEqual(['open', 'timed', 'later']);
  });

  it('keeps a warning from its issue time until its release time', () => {
    expect(warningsAt([open, timed, later], t(1)).map((w) => w.id)).toEqual(['timed']);
    expect(warningsAt([open, timed, later], t(3)).map((w) => w.id)).toEqual(['timed', 'later']);
    expect(warningsAt([open, timed, later], t(5)).map((w) => w.id)).toEqual(['later']);
    expect(warningsAt([open, timed, later], t(9))).toEqual([]);
  });
});

describe('markers', () => {
  const reading = { temperatureC: 20, code: 3, isDay: true };
  const place = { id: 'a', name: 'A', latitude: 1, longitude: 2, warnings: [], current: reading };
  const copy = { risks: {}, partialRisks: {} };
  const forecast = {
    location: 'a',
    hours: ['2026-11-03T06:00:00Z', '2026-11-03T07:00:00Z'],
    places: {
      a: { temperatureC: [20, 21], code: [3, 3], isDay: [true, true], precipitationProbability: [10, 43] },
      b: { temperatureC: [20, 21], code: [3, 3], isDay: [true, true] },
    },
  };
  const step = [stepAtHour(Date.parse('2026-11-03T06:20:00Z'), 'UTC', 0)];

  it('reads the chance of rain only for registered places', () => {
    expect(chanceAt(forecast, 'a', { ...step[0], chanceIndex: 1 })).toBe(43);
    expect(chanceAt(forecast, 'b', step[0])).toBeNull();
    expect(chanceAt(undefined, 'a', step[0])).toBeNull();
    expect(markerModel({ ...place, focus: true }, reading, [], copy, () => '', { chance: 43 }).chance).toBe(43);
    expect(markerModel({ ...place, focus: false }, reading, [], copy, () => '', { chance: 43 }).chance).toBeNull();
  });

  it('colors an advisory badge for the ground it sits on', () => {
    const advisory = {
      id: 'w',
      type: '台风',
      level: '蓝色',
      headline: 'w',
      provider: 'china-weather',
      issuedAt: null,
      expiresAt: null,
      url: '',
      partial: false,
    };
    const badge = (darkGround: boolean) =>
      markerModel({ ...place, focus: false }, reading, [advisory], copy, () => '', { darkGround }).badges[0].style;
    expect(badge(false)).toMatchObject({ background: 'transparent', border: '1px solid #777C87' });
    expect(badge(true)).toMatchObject({ background: '#FFFFFF', border: 'none' });
  });
});
