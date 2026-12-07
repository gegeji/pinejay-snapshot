import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fetchMapHourlyForecast, HOURLY_HORIZON_HOURS, TOWN_HOURLY_TTL_MS } from './map-hourly.js';
import { fetchAir, fetchNowcast, fetchOutlookDays } from './map-outlook.js';
import type { WeatherMapPlace } from './map-types.js';

const roots: string[] = [];
async function cacheRoot() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'weather-outlook-test-'));
  roots.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => fs.rm(r, { recursive: true, force: true })));
});

const NOW = Date.parse('2026-11-04T10:20:00Z');
const place = (id: string, focus: boolean, latitude = 22.9): WeatherMapPlace => ({
  id,
  name: id,
  fullName: id,
  latitude,
  longitude: 113.4,
  focus,
  source: 'test',
});

function gmtHours(days: number): string[] {
  const start = Date.parse('2026-11-04T00:00:00Z');
  return Array.from({ length: days * 24 }, (_, i) => new Date(start + i * 3_600_000).toISOString().slice(0, 16));
}

function respond(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

describe('hourly forecast', () => {
  it('reaches past the end of the day after tomorrow in any time zone', () => {
    expect(HOURLY_HORIZON_HOURS).toBeGreaterThanOrEqual(73);
  });

  it('asks for rain only for registered places and bills each coordinate once', async () => {
    const urls: URL[] = [];
    const time = gmtHours(5);
    const fetchHttp = (async (input: URL) => {
      urls.push(input);
      const count = input.searchParams.get('latitude')!.split(',').length;
      const wide = input.searchParams.get('hourly')!.includes('precipitation');
      const row = {
        hourly: {
          time,
          temperature_2m: time.map(() => 25),
          weather_code: time.map(() => 3),
          is_day: time.map(() => 1),
          ...(wide
            ? { precipitation: time.map((_, i) => (i === 13 ? 0.4 : 0)), precipitation_probability: time.map(() => 60) }
            : {}),
        },
      };
      return respond(count === 1 ? row : Array.from({ length: count }, () => row));
    }) as unknown as typeof fetch;
    const forecast = await fetchMapHourlyForecast(
      [place('focus', true), place('a', false, 22.8), place('b', false, 22.7)],
      {
        fetchHttp,
        cacheRoot: await cacheRoot(),
        now: NOW,
      },
    );
    expect(forecast.hours).toHaveLength(HOURLY_HORIZON_HOURS + 1);
    expect(forecast.hours[0]).toBe('2026-11-04T10:00:00.000Z');
    expect(urls).toHaveLength(2);
    const wide = urls.find((url) => url.searchParams.get('hourly')!.includes('precipitation_probability'))!;
    const narrow = urls.find((url) => url !== wide)!;
    expect(wide.searchParams.get('latitude')).toBe('22.9');
    expect(narrow.searchParams.get('hourly')).toBe('temperature_2m,weather_code,is_day');
    expect(narrow.searchParams.get('latitude')).toBe('22.8,22.7');
    expect(forecast.places.focus.precipitationProbability?.[0]).toBe(60);
    expect(forecast.places.focus.precipitationMm?.[3]).toBe(0.4);
    expect(forecast.places.a.precipitationMm).toBeUndefined();
  });

  it('keeps the towns for an hour and the registered place for a quarter of an hour', async () => {
    const time = gmtHours(5);
    const calls: string[] = [];
    const fetchHttp = (async (input: URL) => {
      const wide = input.searchParams.get('hourly')!.includes('precipitation');
      calls.push(wide ? 'focus' : 'town');
      const row = {
        hourly: {
          time,
          temperature_2m: time.map(() => 25),
          weather_code: time.map(() => 3),
          is_day: time.map(() => 1),
          ...(wide ? { precipitation: time.map(() => 0), precipitation_probability: time.map(() => 0) } : {}),
        },
      };
      return respond(row);
    }) as unknown as typeof fetch;
    const root = await cacheRoot();
    const places = [place('focus', true), place('a', false)];
    await fetchMapHourlyForecast(places, { fetchHttp, cacheRoot: root, now: NOW });
    await fetchMapHourlyForecast(places, { fetchHttp, cacheRoot: root, now: NOW + 20 * 60_000 });
    expect(calls).toEqual(['focus', 'town', 'focus']);
    await fetchMapHourlyForecast(places, { fetchHttp, cacheRoot: root, now: NOW + TOWN_HOURLY_TTL_MS + 1 });
    expect(calls.filter((c) => c === 'town')).toHaveLength(2);
  });

  it('still returns the towns when the registered place cannot be read', async () => {
    const time = gmtHours(5);
    const fetchHttp = (async (input: URL) =>
      input.searchParams.get('hourly')!.includes('precipitation')
        ? respond({}, 500)
        : respond({
            hourly: {
              time,
              temperature_2m: time.map(() => 20),
              weather_code: time.map(() => 0),
              is_day: time.map(() => 1),
            },
          })) as unknown as typeof fetch;
    const forecast = await fetchMapHourlyForecast([place('focus', true), place('a', false)], {
      fetchHttp,
      cacheRoot: await cacheRoot(),
      now: NOW,
    });
    expect(Object.keys(forecast.places)).toEqual(['a']);
  });
});

describe('outlook parts', () => {
  it('reads seven local days with one request', async () => {
    const fetchHttp = vi.fn(async (input: URL) => {
      expect(input.searchParams.get('timezone')).toBe('Asia/Hong_Kong');
      return respond({
        daily: {
          time: ['2026-11-04', '2026-11-05'],
          weather_code: [61, 3],
          temperature_2m_min: [23, 22],
          temperature_2m_max: [32, 30],
          precipitation_sum: [2.4, 0],
          precipitation_probability_max: [78, 12],
        },
      });
    });
    const days = await fetchOutlookDays(place('focus', true), 'Asia/Hong_Kong', {
      fetchHttp: fetchHttp as unknown as typeof fetch,
      cacheRoot: await cacheRoot(),
      now: NOW,
    });
    expect(days[0]).toEqual({
      date: '2026-11-04',
      code: 61,
      lowC: 23,
      highC: 32,
      precipitationMm: 2.4,
      precipitationProbability: 78,
    });
    expect(fetchHttp).toHaveBeenCalledTimes(1);
  });

  it('takes the next eight quarter hours after now', async () => {
    const start = Date.parse('2026-11-04T10:00:00Z');
    const time = Array.from({ length: 16 }, (_, i) => new Date(start + i * 900_000).toISOString().slice(0, 16));
    const fetchHttp = (async () =>
      respond({
        minutely_15: { time, precipitation: time.map((_, i) => (i === 3 ? 0.3 : 0)) },
      })) as unknown as typeof fetch;
    const nowcast = await fetchNowcast(place('focus', true), { fetchHttp, cacheRoot: await cacheRoot(), now: NOW });
    expect(nowcast.interpolated).toBe(true);
    expect(nowcast.cells).toHaveLength(8);
    expect(nowcast.cells[0].endAt).toBe('2026-11-04T10:30:00.000Z');
    expect(nowcast.cells[1].precipitationMm).toBe(0.3);
  });

  it('reads the air quality now and by the hour, with the highest value of each period', async () => {
    const time = gmtHours(5);
    const usAqi = time.map((t) => 50 + Number(t.slice(11, 13)));
    const fetchHttp = (async () =>
      respond({
        current: { time: '2026-11-04T10:15', us_aqi: 96, pm2_5: 31.2, pm10: 50, ozone: 70, nitrogen_dioxide: 12 },
        hourly: { time, us_aqi: usAqi },
      })) as unknown as typeof fetch;
    const air = await fetchAir(place('focus', true), 'UTC', { fetchHttp, cacheRoot: await cacheRoot(), now: NOW });
    expect(air.current).toMatchObject({ usAqi: 96, pm2_5: 31.2, nitrogenDioxide: 12 });
    expect(air.modelled).toBe(true);
    expect(air.hourly.startAt).toBe('2026-11-04T10:00:00.000Z');
    expect(air.hourly.usAqi[0]).toBe(60);
    expect(air.periods).toEqual({ today: 73, tomorrow: 73, dayAfter: 73 });
  });

  it('fails when the air quality response has no hourly values', async () => {
    const fetchHttp = (async () => respond({ current: { time: '2026-11-04T10:15' } })) as unknown as typeof fetch;
    await expect(
      fetchAir(place('focus', true), 'UTC', { fetchHttp, cacheRoot: await cacheRoot(), now: NOW }),
    ).rejects.toThrow('Air quality fields missing');
  });
});
