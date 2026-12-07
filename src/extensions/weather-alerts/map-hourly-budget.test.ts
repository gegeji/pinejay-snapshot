import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, initTestDb, runMigrations } from '../../shared/db/index.js';
import { fetchMapHourlyForecast } from './map-hourly.js';
import type { WeatherMapPlace } from './map-types.js';

const NOW = Date.parse('2026-11-13T00:10:00Z');
const focus = { id: 'Focus', name: 'Focus', latitude: 22.71, longitude: 114.35, focus: true } as WeatherMapPlace;
const town = { id: 'Town', name: 'Town', latitude: 22.8, longitude: 114.4, focus: false } as WeatherMapPlace;
let cacheRoot = '';

function source(towns: 'answer' | 'hang' | 'refuse'): typeof fetch {
  const time = Array.from({ length: 120 }, (_, i) =>
    new Date(Date.parse('2026-11-12T00:00:00Z') + i * 3_600_000).toISOString().slice(0, 16),
  );
  const fill = (v: number) => time.map(() => v);
  return vi.fn(async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.searchParams.get('latitude')!.includes(',') || url.searchParams.get('latitude') === '22.8') {
      if (towns === 'hang') return new Promise<Response>(() => undefined);
      if (towns === 'refuse') throw new Error('connect ETIMEDOUT');
      return Response.json([{ hourly: { time, temperature_2m: fill(20), weather_code: fill(3), is_day: fill(1) } }]);
    }
    return Response.json({
      hourly: {
        time,
        temperature_2m: fill(24),
        weather_code: fill(3),
        is_day: fill(1),
        precipitation: fill(0),
        precipitation_probability: fill(0),
      },
    });
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  runMigrations(initTestDb());
  cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'map-hourly-budget-'));
});
afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  closeDb();
  fs.rmSync(cacheRoot, { recursive: true, force: true });
});

type Options = NonNullable<Parameters<typeof fetchMapHourlyForecast>[1]>;
const options = (fetchHttp: typeof fetch): Options => ({ fetchHttp, cacheRoot, now: NOW, qweather: null }) as Options;

describe('hourly forecast within a wait limit', () => {
  it('returns the registered place and leaves out towns whose read is still running', async () => {
    await fetchMapHourlyForecast([focus], options(source('answer')));
    const hanging = source('hang');
    const slowUnderLoad = (async (input: string | URL | Request, init?: RequestInit) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return hanging(input, init);
    }) as typeof fetch;
    const started = performance.now();
    const result = await fetchMapHourlyForecast([focus, town], {
      ...options(slowUnderLoad),
      serveStale: true,
      maxWaitMs: 100,
    });
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(Object.keys(result.places)).toEqual(['Focus']);
  });

  it('serves a town forecast past its TTL at once while the read hangs', async () => {
    await fetchMapHourlyForecast([focus, town], options(source('answer')));
    const later = NOW + 2 * 3_600_000;
    const hanging = source('hang');
    const result = await fetchMapHourlyForecast([focus, town], {
      ...options(hanging),
      now: later,
      serveStale: true,
      maxWaitMs: 0,
    });
    expect(Object.keys(result.places).sort()).toEqual(['Focus', 'Town']);
  });

  it('keeps the earlier behaviour for callers that do not serve stale copies', async () => {
    await fetchMapHourlyForecast([focus, town], options(source('answer')));
    const later = NOW + 2 * 3_600_000;
    const result = await fetchMapHourlyForecast([focus, town], { ...options(source('refuse')), now: later });
    expect(Object.keys(result.places)).toContain('Town');
  });
});
