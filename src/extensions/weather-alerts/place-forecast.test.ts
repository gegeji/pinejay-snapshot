import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  qweather: vi.fn(),
  health: [] as Array<[string, string | null, boolean]>,
}));
vi.mock('./qweather-source.js', () => ({ fetchQWeatherHourly: state.qweather }));
vi.mock('./forecast-health.js', () => ({
  recordForecastSourceResult: (source: string, error: unknown, options: { backupServed?: boolean } = {}) =>
    state.health.push([source, error === null ? null : String(error), options.backupServed ?? false]),
}));

import { readPlaceHourly, wmoFromQWeather } from './place-forecast.js';
import type { QWeatherHour } from './qweather-source.js';

const NOW = Date.parse('2026-11-13T00:10:00Z');
const place = { id: '坪山区', name: '坪山区', latitude: 22.71, longitude: 114.35 } as never;
let cacheRoot = '';

function openMeteo(rainAt: Record<string, [number, number]> = {}, fields: 'all' | 'rain-only' = 'all'): typeof fetch {
  const time = Array.from({ length: 120 }, (_, i) =>
    new Date(Date.parse('2026-11-12T00:00:00Z') + i * 3_600_000).toISOString().slice(0, 16),
  );
  const rain = time.map((t) => rainAt[t]?.[0] ?? 0);
  const probability = time.map((t) => rainAt[t]?.[1] ?? 0);
  const all = (v: number) => time.map(() => v);
  return vi.fn(async () =>
    Response.json({
      hourly:
        fields === 'all'
          ? {
              time,
              temperature_2m: all(24),
              weather_code: all(3),
              is_day: all(1),
              precipitation: rain,
              precipitation_probability: probability,
              uv_index: all(6),
              wind_gusts_10m: all(30),
              visibility: all(20000),
            }
          : { time, precipitation: rain, precipitation_probability: probability },
    }),
  ) as unknown as typeof fetch;
}
const down = vi.fn(async () => {
  throw new Error('The operation was aborted due to timeout');
}) as unknown as typeof fetch;

function qweatherHours(rainStartingAt: Record<string, [number, number]> = {}): QWeatherHour[] {
  return Array.from({ length: 96 }, (_, i) => {
    const start = Date.parse('2026-11-13T00:00:00Z') + i * 3_600_000;
    const key = new Date(start).toISOString().slice(0, 16);
    const [mm, chance] = rainStartingAt[key] ?? [0, 0];
    return {
      endsAt: new Date(start + 3_600_000).toISOString(),
      temperatureC: 23,
      conditionCode: mm > 0 ? '302' : '101',
      precipitationMm: mm,
      precipitationProbability: chance,
      uvIndex: 5,
      gustKmh: 36,
      visibilityM: 9000,
    };
  });
}

beforeEach(() => {
  cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'place-forecast-'));
  state.qweather.mockReset();
  state.health.length = 0;
  vi.mocked(down).mockClear();
});
afterEach(() => fs.rmSync(cacheRoot, { recursive: true, force: true }));

describe('readPlaceHourly', () => {
  it('reads Open-Meteo first and keeps every value on the hour it ends', async () => {
    const forecast = await readPlaceHourly(place, {
      now: NOW,
      cacheRoot,
      fetchHttp: openMeteo({ '2026-11-13T06:00': [2.4, 70] }),
      qweather: null,
    });
    expect(forecast.source).toBe('open-meteo');
    expect(forecast.hours[0]).toBe('2026-11-13T00:00:00.000Z');
    const at = forecast.hours.indexOf('2026-11-13T06:00:00.000Z');
    expect([forecast.precipitationMm[at], forecast.precipitationProbability[at]]).toEqual([2.4, 70]);
    expect([forecast.uvIndex[at], forecast.gustKmh[at], forecast.visibilityM[at]]).toEqual([6, 30, 20000]);
    expect(state.qweather).not.toHaveBeenCalled();
    expect(state.health).toEqual([['open-meteo-forecast', null, false]]);
  });

  it('keeps the rain when Open-Meteo leaves out the other fields', async () => {
    const forecast = await readPlaceHourly(place, {
      now: NOW,
      cacheRoot,
      fetchHttp: openMeteo({ '2026-11-13T06:00': [1, 50] }, 'rain-only'),
      qweather: null,
    });
    expect(forecast.precipitationMm.some((v) => v === 1)).toBe(true);
    expect(forecast.uvIndex.every((v) => v === null)).toBe(true);
  });

  it('falls back to QWeather, moving its hour-start stamps to the hour end', async () => {
    state.qweather.mockResolvedValue(qweatherHours({ '2026-11-13T06:00': [3.5, 90] }));
    const forecast = await readPlaceHourly(place, { now: NOW, cacheRoot, fetchHttp: down });
    expect(forecast.source).toBe('qweather');
    const at = forecast.hours.indexOf('2026-11-13T07:00:00.000Z');
    expect([forecast.precipitationMm[at], forecast.precipitationProbability[at]]).toEqual([3.5, 90]);
    expect(forecast.precipitationMm[at - 1]).toBe(0);
    expect(forecast.code[at]).toBe(95);
    expect(state.health).toEqual([
      ['open-meteo-forecast', 'Error: The operation was aborted due to timeout', true],
      ['qweather-hourly', null, false],
    ]);
  });

  it('goes straight to QWeather, without a request, while Open-Meteo is being skipped', async () => {
    state.qweather.mockResolvedValue(qweatherHours());
    for (let i = 0; i < 3; i++)
      await readPlaceHourly(place, { now: NOW + i * 20 * 60_000, cacheRoot, fetchHttp: down });
    expect(down).toHaveBeenCalledTimes(3);
    const forecast = await readPlaceHourly(place, { now: NOW + 60 * 60_000, cacheRoot, fetchHttp: down });
    expect(forecast.source).toBe('qweather');
    expect(down).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['an empty rain array', () => []],
    ['rain that is null in every hour', (n: number) => Array.from({ length: n }, () => null)],
  ])('treats %s from Open-Meteo as unread: QWeather answers and nothing invalid is cached', async (_, rain) => {
    const time = Array.from({ length: 120 }, (_, i) =>
      new Date(Date.parse('2026-11-12T00:00:00Z') + i * 3_600_000).toISOString().slice(0, 16),
    );
    const empty = vi.fn(async () =>
      Response.json({
        hourly: { time, precipitation: rain(time.length), precipitation_probability: time.map(() => null) },
      }),
    ) as unknown as typeof fetch;
    state.qweather.mockResolvedValue(qweatherHours({ '2026-11-13T06:00': [3.5, 90] }));
    const forecast = await readPlaceHourly(place, { now: NOW, cacheRoot, fetchHttp: empty });
    expect(forecast.source).toBe('qweather');
    expect(forecast.precipitationMm[forecast.hours.indexOf('2026-11-13T07:00:00.000Z')]).toBe(3.5);
    expect(state.health.map(([source, error, backup]) => [source, !!error, backup])).toEqual([
      ['open-meteo-forecast', true, true],
      ['qweather-hourly', false, false],
    ]);

    fs.rmSync(cacheRoot, { recursive: true, force: true });
    await expect(readPlaceHourly(place, { now: NOW, cacheRoot, fetchHttp: empty, qweather: null })).rejects.toThrow(
      /rain/,
    );
    const good = openMeteo({ '2026-11-13T06:00': [2.4, 70] });
    const later = await readPlaceHourly(place, { now: NOW + 60_000, cacheRoot, fetchHttp: good, qweather: null });
    expect(later.source).toBe('open-meteo');
    expect(good).toHaveBeenCalledTimes(1);
  });

  it('keeps an Open-Meteo forecast of no rain at all, without asking QWeather', async () => {
    const forecast = await readPlaceHourly(place, { now: NOW, cacheRoot, fetchHttp: openMeteo() });
    expect(forecast.source).toBe('open-meteo');
    expect(forecast.precipitationMm.every((v) => v === 0)).toBe(true);
    expect(state.qweather).not.toHaveBeenCalled();
  });

  it('counts QWeather hours without any rain value as a failed backup', async () => {
    state.qweather.mockResolvedValue(qweatherHours().map((h) => ({ ...h, precipitationMm: null })));
    await expect(readPlaceHourly(place, { now: NOW, cacheRoot, fetchHttp: down })).rejects.toThrow(/QWeather: .*rain/);
    expect(state.health.map(([source, error, backup]) => [source, !!error, backup])).toEqual([
      ['open-meteo-forecast', true, false],
      ['qweather-hourly', true, false],
    ]);
  });

  it('fails, rather than returning no rain, when neither source answers', async () => {
    state.qweather.mockRejectedValue(new Error('QWeather HTTP 503'));
    await expect(readPlaceHourly(place, { now: NOW, cacheRoot, fetchHttp: down })).rejects.toThrow(
      /Open-Meteo: .*timeout; QWeather: QWeather HTTP 503/,
    );
    expect(state.health.map(([source, error, backup]) => [source, !!error, backup])).toEqual([
      ['open-meteo-forecast', true, false],
      ['qweather-hourly', true, false],
    ]);
  });

  it('does not count an unconfigured backup as a failing source', async () => {
    state.qweather.mockRejectedValue(new Error('QWeather hourly forecast is not configured'));
    await expect(readPlaceHourly(place, { now: NOW, cacheRoot, fetchHttp: down })).rejects.toThrow();
    expect(state.health.map(([source]) => source)).toEqual(['open-meteo-forecast']);
  });

  it('gives an old copy only to a caller that accepts one, and only within its limit', async () => {
    await readPlaceHourly(place, { now: NOW, cacheRoot, fetchHttp: openMeteo(), qweather: null });
    state.qweather.mockRejectedValue(new Error('QWeather HTTP 503'));
    const later = NOW + 2 * 3_600_000;
    await expect(readPlaceHourly(place, { now: later, cacheRoot, fetchHttp: down })).rejects.toThrow();
    const stale = await readPlaceHourly(place, { now: later, cacheRoot, fetchHttp: down, maxStaleMs: 3 * 3_600_000 });
    expect(stale.source).toBe('open-meteo');
    expect(stale.hours[0]).toBe('2026-11-13T02:00:00.000Z');
    await expect(
      readPlaceHourly(place, { now: later, cacheRoot, fetchHttp: down, maxStaleMs: 3_600_000 }),
    ).rejects.toThrow();
  });
});

describe('wmoFromQWeather', () => {
  it('draws the same icon kind as the QWeather code', () => {
    expect(['100', '101', '104', '305', '307', '302', '304', '400', '501', '999', null].map(wmoFromQWeather)).toEqual([
      0,
      2,
      3,
      61,
      65,
      95,
      96,
      71,
      45,
      null,
      null,
    ]);
  });
});
