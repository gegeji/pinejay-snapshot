import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configureWeatherMapRuntime } from './map-runtime.js';
import { drainWeatherMapRenders, renderWeatherMap } from './map-renderer.js';
import { bindWeatherHost, type WeatherHost } from './host.js';
import type { WeatherMapInput, WeatherMapSnapshot } from './map-types.js';

const focus = {
  id: 'focus',
  name: '荷城街道',
  fullName: '广东省佛山市高明区荷城街道',
  latitude: 22.9,
  longitude: 112.89,
  focus: true,
  source: 'fixture',
};
const nearby = { ...focus, id: 'nearby', name: '杨和镇', fullName: '广东省佛山市高明区杨和镇', focus: false };
vi.mock('./map-geography.js', async (original) => ({
  ...(await original<typeof import('./map-geography.js')>()),
  getWeatherNeighborhood: async () => ({ focus, places: [focus, nearby], unresolved: [] }),
  resolveWarningPlaceIdentity: async (place: unknown) => place,
}));
vi.mock('./forecast-health.js', () => ({ recordForecastSourceResult: () => undefined }));

const period = (start: string, end: string, text: string, code: string, low: number, high: number) => ({
  forecastStartTime: start,
  forecastEndTime: end,
  condition: { text, code },
  temperatureMin: { value: low, unit: '°C' },
  temperatureMax: { value: high, unit: '°C' },
  precipitation: { amount: { value: 0, unit: 'mm' }, probability: 0.1 },
});
const day = (date: string, next: string) => ({
  daytime: period(`${date}T07:00+08:00`, `${date}T19:00+08:00`, '多云', '101', 18, 25),
  nighttime: period(`${date}T19:00+08:00`, `${next}T07:00+08:00`, '晴', '150', 15, 19),
});
vi.mock('./qweather-client.js', async (original) => ({
  ...(await original<typeof import('./qweather-client.js')>()),
  readQWeatherConfig: () => ({
    host: 'fixture.qweatherapi.com',
    keyId: 'fixture-key',
    developerId: 'fixture-developer',
    projectId: 'fixture-project',
    privateKeyPath: '/nonexistent',
    budget: {},
  }),
  requestQWeather: async () => ({
    days: [day('2026-11-20', '2026-11-21'), day('2026-11-21', '2026-11-22'), day('2026-11-22', '2026-11-23')],
  }),
}));

const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await drainWeatherMapRenders();
  bindWeatherHost(null);
  configureWeatherMapRuntime({});
  await Promise.all(roots.splice(0).map((p) => fs.rm(p, { recursive: true, force: true })));
});

function renderedSnapshot(html: string): WeatherMapSnapshot {
  const match = /const snapshot = (\{.*?\});\n/s.exec(html);
  if (!match) throw new Error('rendered page has no snapshot');
  return JSON.parse(match[1]) as WeatherMapSnapshot;
}

describe('daily weather map periods', () => {
  it('reports the day and night periods the image draws, in the image time zone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-20T00:30:00.000Z'));
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'weather-daily-periods-'));
    roots.push(root);
    configureWeatherMapRuntime({ cacheRoot: root, mapboxPublicToken: 'pk.fixture' });
    const pages: string[] = [];
    const rasterize = vi.fn(async (page: { html: string }) => {
      pages.push(page.html);
      return Buffer.from('fixture-render');
    });
    bindWeatherHost({ render: { rasterize } } as unknown as WeatherHost);
    const input = {
      area: {
        area_name: '广东省佛山市高明区',
        provider: 'china-weather',
        time_zone: 'Asia/Shanghai',
        latitude: 22.9,
        longitude: 112.89,
        provider_config_json: '{}',
      },
      mode: 'daily',
      forecastDate: '2026-11-20',
      alerts: [],
      observedAt: '2026-11-20T00:30:00.000Z',
    } as unknown as WeatherMapInput;

    const rendered = await renderWeatherMap(input);
    const snapshot = renderedSnapshot(pages[0]);
    const drawn = snapshot.places.find((p) => p.focus)!.periods!;
    const local = new Intl.DateTimeFormat('sv-SE', {
      timeZone: snapshot.timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    expect(rendered.daily).toEqual({
      forecastDate: snapshot.forecastDate,
      timeZone: snapshot.timeZone,
      periods: drawn.map((p) => ({
        key: p.key,
        start: local.format(new Date(p.startAt)),
        end: local.format(new Date(p.endAt)),
      })),
    });
    expect(rendered.daily!.periods).toEqual([
      { key: 'day', start: '2026-11-20 07:00', end: '2026-11-20 19:00' },
      { key: 'night', start: '2026-11-20 19:00', end: '2026-11-21 07:00' },
    ]);

    const again = await renderWeatherMap(input);
    expect(again.cached).toBe(true);
    expect(again.daily).toEqual(rendered.daily);
  });
});
