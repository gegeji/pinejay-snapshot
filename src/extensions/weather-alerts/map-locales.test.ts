import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { weatherMapCopy } from './map-copy.js';
import { weatherMapResources, weatherMapLocales } from '../../shared/i18n/weather-map-copy.js';
import { configureWeatherMapRuntime } from './map-runtime.js';
import { renderWeatherMap, drainWeatherMapRenders } from './map-renderer.js';
import { bindWeatherHost, type WeatherHost } from './host.js';
import type { WeatherMapInput } from './map-types.js';
const place = {
  id: 'fixture',
  name: 'Fixture Town',
  fullName: 'Fixture Town',
  latitude: 1,
  longitude: 2,
  focus: true,
  source: 'fixture',
};
vi.mock('./map-geography.js', () => ({
  getWeatherNeighborhood: async () => ({ focus: place, places: [place], unresolved: [] }),
}));
vi.mock('./map-weather.js', () => ({
  fetchMapCurrentWeather: async () =>
    new Map([['fixture', { temperatureC: 23, code: 2, isDay: true, time: '2026-10-15T00:00:00Z' }]]),
}));
const roots: string[] = [];
afterEach(async () => {
  await drainWeatherMapRenders();
  bindWeatherHost(null);
  configureWeatherMapRuntime({});
  await Promise.all(roots.splice(0).map((p) => fs.rm(p, { recursive: true, force: true })));
});
describe('weather map locale context', () => {
  it('uses all four native copies without mutating shared language', () => {
    expect(weatherMapLocales.map((locale) => weatherMapCopy(locale, 'Fixture').nearby)).toEqual([
      'Fixture周边',
      'Around Fixture',
      'Fixture周邊',
      'Fixture周辺',
    ]);
    expect(weatherMapCopy('en').partialRisks.rain).toBe('Rain warning in parts of the area');
    expect(weatherMapCopy('zh-CN').title).toBe('天气地图');
  });
  it('isolates rendered cache by language and coalesces the same language', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'weather-locale-'));
    roots.push(root);
    configureWeatherMapRuntime({ cacheRoot: root, mapboxPublicToken: 'pk.fixture' });
    const rasterize = vi.fn(async () => Buffer.from('fixture-render'));
    bindWeatherHost({ render: { rasterize } } as unknown as WeatherHost);
    const input = {
      area: { area_name: 'Fixture Town', provider: 'open-meteo', time_zone: 'UTC', provider_config_json: '{}' },
      alerts: [],
      observedAt: '2026-10-15T00:00:00Z',
    } as unknown as WeatherMapInput;
    const maps = await Promise.all(
      [...weatherMapLocales, 'en' as const].map((locale) => renderWeatherMap({ ...input, locale })),
    );
    expect(maps[4].cacheKey).toBe(maps[1].cacheKey);
    expect([maps[1].cached, maps[4].cached].filter(Boolean)).toHaveLength(1);
    expect(maps.filter((m, i) => i !== 1 && i !== 4).every((m) => !m.cached)).toBe(true);
    expect(new Set(maps.map((m) => m.cacheKey)).size).toBe(4);
    expect(rasterize).toHaveBeenCalledTimes(4);
    const repeat = await Promise.all([
      renderWeatherMap({ ...input, locale: 'en' }),
      renderWeatherMap({ ...input, locale: 'en' }),
    ]);
    expect(repeat.every((m) => m.cached)).toBe(true);
    expect(rasterize).toHaveBeenCalledTimes(4);
    expect((await renderWeatherMap(input)).cacheKey).toBe(maps[0].cacheKey);
    const priorCopy = weatherMapResources.en.translation.weatherMap.title;
    try {
      weatherMapResources.en.translation.weatherMap.title = 'Revised weather map';
      const revised = await renderWeatherMap({ ...input, locale: 'en' });
      expect(revised.cacheKey).not.toBe(maps[1].cacheKey);
      expect(revised.cached).toBe(false);
    } finally {
      weatherMapResources.en.translation.weatherMap.title = priorCopy;
    }
    await expect(renderWeatherMap({ ...input, locale: 'fr' } as unknown as WeatherMapInput)).rejects.toMatchObject({
      failure: { code: 'weather_map_locale_invalid' },
    });
  });
});
