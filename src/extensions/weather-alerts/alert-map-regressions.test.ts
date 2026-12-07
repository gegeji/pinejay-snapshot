import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { retryWeatherRasterization } from './map-renderer.js';
import { buildWeatherMapSnapshot } from './map-renderer.js';
import * as geography from './map-geography.js';
import * as currentWeather from './map-weather.js';
import { HeadlessRenderer } from '../../shared/headless-render/renderer.js';
import { coversWeatherPlace } from './map-coverage.js';
import { getWeatherNeighborhood, locateWeatherAdministrativeArea } from './map-geography.js';
import { cachedWeatherData, GEOGRAPHY_TTL_MS } from './map-cache.js';
import { renderWeatherChanges } from './delivery.js';
import type { NormalizedWeatherAlert } from './types.js';

const warning = {
  areaName: '广东省中山市',
  file: 'a',
  identifier: 'a',
  type: '暴雨',
  level: '橙色',
  headline: '暴雨橙色预警',
  detailAvailable: true,
  sourceUrl: 'https://www.weather.com.cn/alarm/a',
} as NormalizedWeatherAlert;

it('samples repeated covered towns while keeping every independent warning in the actual template selector', async () => {
  const html = await fs.readFile(new URL('./assets/map.html', import.meta.url), 'utf8');
  const source = html.match(/const visible = markers\.filter[\s\S]*?(?=for \(const \{ node \} of markers\))/)?.[0];
  expect(source).toBeTruthy();
  const moduleUrl = new URL('./assets/visuals.mjs', import.meta.url).href;
  const visuals = await import(moduleUrl);
  const select = new Function('markers', 'budget', 'map', 'selectWeatherMarkers', source + '\nreturn selected;');
  const markers = Array.from({ length: 26 }, (_, i) => ({
    p: {
      id: String(i),
      focus: i === 0,
      latitude: 150 + Math.floor(i / 6) * 150,
      longitude: 60 + (i % 6) * 130,
      alerts: i === 0 ? [] : [{ identifier: 'warning-' + (i % 5) }],
    },
  }));
  const map = { project: ([x, y]: number[]) => ({ x, y }) };
  const selected = select(markers, 8, map, visuals.selectWeatherMarkers);
  expect(selected.length).toBeLessThanOrEqual(8);
  expect(selected.some((m: (typeof markers)[number]) => m.p.focus)).toBe(true);
  expect(new Set(selected.flatMap((m: (typeof markers)[number]) => m.p.alerts.map((a) => a.identifier))).size).toBe(5);
  const ordinary = markers.map((m) => ({ p: { ...m.p, alerts: [] } }));
  expect(select(ordinary, 18, map, visuals.selectWeatherMarkers)).toHaveLength(18);
});

it('keeps warning coverage without filling an unavailable-temperature map with question marks', async () => {
  const moduleUrl = new URL('./assets/visuals.mjs', import.meta.url).href;
  const { weatherDisplayPlaces, hasWeatherReading, selectWeatherMarkers } = await import(moduleUrl);
  const base = { latitude: 150, longitude: 150, weather: { temperatureC: null, code: -1 }, alerts: [] };
  const places = [
    { ...base, id: 'focus', focus: true },
    { ...base, id: 'ordinary' },
    { ...base, id: 'warn1', alerts: [{ identifier: 'rain' }] },
    { ...base, id: 'warn2', alerts: [{ identifier: 'rain' }] },
  ];
  const display = weatherDisplayPlaces(places, false);
  expect(display.map((p: { id: string }) => p.id)).toEqual(['focus', 'warn1', 'warn2']);
  expect(display.some(hasWeatherReading)).toBe(false);
  expect(
    selectWeatherMarkers(
      display.map((p: unknown) => ({ p })),
      0,
      () => ({ x: 150, y: 150 }),
    ),
  ).toHaveLength(2);
  expect(hasWeatherReading({ ...base, weather: { temperatureC: 0, code: 0 } })).toBe(true);
  expect(weatherDisplayPlaces(places, true)).toHaveLength(4);
});

it('rejects an empty weather-only map but can retain official warnings when cached readings are stale', async () => {
  const focus = { id: 'p', name: 'p', fullName: 'p', latitude: 0, longitude: 0, focus: true, source: 'fixture' };
  const geo = vi
    .spyOn(geography, 'getWeatherNeighborhood')
    .mockResolvedValue({ focus, places: [focus], unresolved: [] });
  const weather = vi
    .spyOn(currentWeather, 'fetchMapCurrentWeather')
    .mockResolvedValue(new Map([['p', { temperatureC: null, code: -1, time: '2026-09-14T00:00Z', isDay: true }]]));
  const input = {
    area: { area_name: 'p', provider: 'china-weather', time_zone: 'UTC', provider_config_json: '{}' } as never,
    observedAt: '2026-09-14T07:00:00Z',
    alerts: [] as NormalizedWeatherAlert[],
  };
  try {
    await expect(buildWeatherMapSnapshot(input)).rejects.toMatchObject({ failure: { code: 'weather_map_no_data' } });
    const result = await buildWeatherMapSnapshot({ ...input, alerts: [{ ...warning, areaName: 'p' }] });
    expect(result.alerts).toHaveLength(1);
    expect(result.places[0].weather?.temperatureC).toBeNull();
  } finally {
    geo.mockRestore();
    weather.mockRestore();
  }
});

it('limits Zhongshan orange upgrade to the explicitly named towns', () => {
  const alert = {
    ...warning,
    content:
      '中山市气象台14时36分将板芙镇、南区街道、东区街道、五桂山街道暴雨预警信号升级为橙色，其余地区暴雨黄色预警信号继续生效。',
  };
  const place = (name: string) => ({
    id: name,
    name,
    fullName: '广东省中山市' + name,
    latitude: 22.5,
    longitude: 113.4,
    source: 'fixture',
  });
  expect(coversWeatherPlace(alert, place('东区街道'))).toBe('covered');
  expect(coversWeatherPlace(alert, place('小榄镇'))).toBe('excluded');
});

it('does not display an Amap empty-array administrative field as an empty place name', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'weather-name-'));
  try {
    const place = await locateWeatherAdministrativeArea('广东省中山市', {
      cacheRoot: root,
      amapKey: 'fixture',
      fetchHttp: async () =>
        new Response(
          JSON.stringify({
            status: '1',
            geocodes: [
              {
                formatted_address: '广东省中山市',
                province: '广东省',
                city: [],
                district: [],
                location: '113.39,22.52',
              },
            ],
          }),
        ),
    });
    expect(place.name).toBe('中山市');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('repairs a cached blank city focus without refetching its administrative hierarchy', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'weather-city-cache-'));
  const name = '广东省中山市';
  const focus = {
    id: name,
    fullName: name,
    name: [],
    latitude: 22.52,
    longitude: 113.39,
    focus: true,
    source: 'cached administrative identity',
  };
  try {
    await cachedWeatherData(
      `weather-neighborhood-v2:${name}:22.52:113.39:35`,
      GEOGRAPHY_TTL_MS,
      async () => ({ focus, places: [focus], unresolved: [] }),
      { root },
    );
    const area = {
      area_name: name,
      provider: 'china-weather',
      latitude: 22.52,
      longitude: 113.39,
      provider_config_json: '{}',
    } as never;
    const result = await getWeatherNeighborhood(area, {
      cacheRoot: root,
      fetchHttp: async () => new Response(JSON.stringify({ elements: [] })),
    });
    expect(result.focus.name).toBe('中山市');
    expect(result.places[0].name).toBe('中山市');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('puts the warning title in a clickable link instead of a raw URL line', () => {
  expect(
    renderWeatherChanges([
      {
        areaName: warning.areaName,
        kind: 'issued',
        current: warning,
        previous: null,
        detectedAt: '2026-09-14T06:48:00Z',
      },
    ]),
  ).toBe('**中山市**：新增[暴雨橙色预警](https://www.weather.com.cn/alarm/a)');
});

it('keeps brackets in a warning label and parentheses in the source URL inside one link', () => {
  const a = {
    ...warning,
    type: null,
    level: null,
    headline: '[局部] 暴雨预警',
    sourceUrl: 'https://example.test/alert(a)',
  };
  expect(
    renderWeatherChanges([
      { areaName: a.areaName, kind: 'issued', current: a, previous: null, detectedAt: '2026-09-14T06:48:00Z' },
    ]),
  ).toBe('**中山市**：新增[\\[局部\\] 暴雨预警](https://example.test/alert%28a%29)');
});

it('retries a transient browser failure once and never repeats a deterministic layout failure', async () => {
  const transient = Object.assign(new Error('Navigation timeout of 30000 ms exceeded'), { name: 'TimeoutError' });
  const render = vi.fn().mockRejectedValueOnce(transient).mockResolvedValue(Buffer.from('png'));
  expect(await retryWeatherRasterization(render)).toEqual(Buffer.from('png'));
  expect(render).toHaveBeenCalledTimes(2);
  const broken = vi
    .fn()
    .mockRejectedValue(new Error('widget render failed: Weather labels could not be displayed completely'));
  await expect(retryWeatherRasterization(broken)).rejects.toThrow('Weather labels');
  expect(broken).toHaveBeenCalledTimes(1);
  const offline = vi.fn().mockRejectedValue(transient);
  await expect(retryWeatherRasterization(offline)).rejects.toBe(transient);
  expect(offline).toHaveBeenCalledTimes(2);
  const disconnected = vi.fn().mockRejectedValue(new Error('browser disconnected'));
  await expect(retryWeatherRasterization(disconnected)).rejects.toThrow('disconnected');
  expect(disconnected).toHaveBeenCalledTimes(1);
});

it('closes a timed-out page and uses a new page on the successful weather retry', async () => {
  const pages: Array<{ close: ReturnType<typeof vi.fn> }> = [];
  const browser = {
    close: vi.fn(),
    newPage: vi.fn(async () => {
      const first = pages.length === 0;
      const page = {
        setViewport: vi.fn(),
        goto: vi.fn(async () => {
          if (first) throw Object.assign(new Error('Navigation timeout'), { name: 'TimeoutError' });
        }),
        waitForFunction: vi.fn(),
        evaluate: vi.fn(async (expression: string) => (expression.includes('widgetRenderError') ? '' : 900)),
        screenshot: vi.fn(async () => Buffer.from('png')),
        close: vi.fn(),
      };
      pages.push(page);
      return page;
    }),
  };
  const rasterizer = new HeadlessRenderer({
    launcher: { launch: vi.fn(async () => browser) } as never,
    navigationTimeoutMs: 30000,
  });
  try {
    expect(await retryWeatherRasterization(() => rasterizer.rasterize('http://example/map'))).toEqual(
      Buffer.from('png'),
    );
    expect(browser.newPage).toHaveBeenCalledTimes(2);
    expect(pages.every((page) => page.close.mock.calls.length === 1)).toBe(true);
  } finally {
    await rasterizer.shutdown();
  }
});

it('badges the focus chip for a district warning that repeats its own name instead of its towns', async () => {
  const place = (name: string, focus = false) => ({
    id: name === '高明区' ? '广东省佛山市高明区' : '广东省佛山市高明区' + name,
    name,
    fullName: name === '高明区' ? '广东省佛山市高明区' : '广东省佛山市高明区' + name,
    city: '佛山市',
    district: '高明区',
    latitude: 22.9,
    longitude: 112.89,
    source: 'fixture',
    ...(focus ? { focus: true } : {}),
  });
  const focus = place('高明区', true);
  const places = [focus, place('荷城街道'), place('明城镇'), place('杨和镇')];
  const geo = vi.spyOn(geography, 'getWeatherNeighborhood').mockResolvedValue({ focus, places, unresolved: [] });
  const weather = vi
    .spyOn(currentWeather, 'fetchMapCurrentWeather')
    .mockResolvedValue(
      new Map(places.map((p) => [p.id, { temperatureC: 27, code: 0, time: '2026-09-21T00:22:34Z', isDay: true }])),
    );
  try {
    const snapshot = await buildWeatherMapSnapshot({
      area: {
        area_name: '广东省佛山市高明区',
        provider: 'china-weather',
        time_zone: 'Asia/Shanghai',
        provider_config_json: '{"nearbyRadiusKm":35}',
        latitude: 22.9032867,
        longitude: 112.8866883,
      } as never,
      observedAt: '2026-09-21T00:22:34.631Z',
      alerts: [
        {
          ...warning,
          areaName: '广东省佛山市高明区',
          type: '雷雨大风',
          level: '黄色',
          headline: '广东省佛山市高明区发布雷雨大风黄色预警信号',
          content:
            '【高明区雷雨大风黄色预警信号】目前我区正受雷雨云团影响，预计未来1到2小时我区有强雷雨，伴有短时强降水和8级左右阵风。' +
            '高明区气象台于2026年9月21日8时10分发布高明区雷雨大风黄色预警信号。区应急局、区气象局特别提醒：请注意防御雷暴、' +
            '局地大风等强对流天气及其引发的次生灾害。（预警信息来源：国家预警信息发布中心）',
        },
      ],
    });
    const badged = snapshot.places.filter((p) => p.alerts.length).map((p) => p.name);
    expect(badged).toEqual(['高明区']);
  } finally {
    geo.mockRestore();
    weather.mockRestore();
  }
});
