import { afterEach, expect, it, vi } from 'vitest';
import { buildWeatherMapSnapshot } from './map-renderer.js';
import * as geography from './map-geography.js';
import * as current from './map-weather.js';
import type { NormalizedWeatherAlert, WeatherAlertAreaRow } from './types.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const district = '广东省佛山市高明区';
const focus = {
  id: district,
  name: '高明区',
  fullName: district,
  district: '高明区',
  latitude: 22.9,
  longitude: 112.9,
  focus: true,
  source: 'fixture',
};
const yanghe = { ...focus, id: 'yanghe', name: '杨和镇', fullName: district + '杨和镇', focus: false };
const alert = {
  areaName: district,
  file: 'storm',
  identifier: 'storm',
  type: '雷雨大风',
  level: '黄色',
  headline: '高明区雷雨大风黄色预警',
  detailAvailable: true,
  sourceUrl: 'https://www.weather.com.cn/alarm/storm',
  content: '高明区气象台发布高明区雷雨大风黄色预警信号。',
  coverage: 'local',
} as NormalizedWeatherAlert;

async function snapshot(alerts: NormalizedWeatherAlert[]) {
  vi.spyOn(geography, 'getWeatherNeighborhood').mockResolvedValue({ focus, places: [focus, yanghe], unresolved: [] });
  vi.spyOn(current, 'fetchMapCurrentWeather').mockResolvedValue(
    new Map(
      [focus, yanghe].map((p) => [p.id, { code: 3, temperatureC: 27, isDay: true, time: '2026-10-02T01:00:00Z' }]),
    ),
  );
  return buildWeatherMapSnapshot({
    area: {
      area_name: district,
      provider: 'china-weather',
      provider_config_json: '{}',
      time_zone: 'Asia/Shanghai',
    } as WeatherAlertAreaRow,
    observedAt: '2026-10-02T01:08:56Z',
    alerts,
  });
}

it('keeps applicable weather risk on towns even when the shared district badge is shown only on focus', async () => {
  const result = await snapshot([alert]);
  expect(result.places.find((p) => p.id === yanghe.id)?.alerts).toEqual([]);
  expect(result.places.find((p) => p.id === yanghe.id)?.weatherAlerts).toEqual([alert]);
  expect(result.places.find((p) => p.focus)?.weatherAlerts).toEqual([alert]);
  expect(result.places.find((p) => p.focus)?.weather?.temperatureC).toBe(27);
});

it('does not carry expired warnings into current weather risk or badges', async () => {
  const result = await snapshot([{ ...alert, expiresAt: '2026-10-02T00:00:00Z' }]);
  expect(result.alerts).toEqual([]);
  expect(result.places.every((p) => p.weatherAlerts?.length === 0 && p.alerts.length === 0)).toBe(true);
});

it('interprets unzoned China warning expiry in China time independently of the Host timezone', async () => {
  vi.stubEnv('TZ', 'UTC');
  expect(new Date('2026-10-02 09:00:00').toISOString()).toBe('2026-10-02T09:00:00.000Z');
  const result = await snapshot([{ ...alert, expiresAt: '2026-10-02 09:00:00' }]);
  expect(result.alerts).toEqual([]);
});

it('summarizes applicable partial district warnings on the focus as well as covered towns', async () => {
  const partial = { ...alert, content: '高明区气象台发布杨和镇雷雨大风黄色预警信号。' };
  const result = await snapshot([partial]);
  expect(result.places.find((p) => p.focus)?.alerts).toEqual([partial]);
  expect(result.places.find((p) => p.focus)?.weatherAlerts).toEqual([{ ...partial, partial: true }]);
  expect(result.places.find((p) => p.id === yanghe.id)?.alerts).toEqual([partial]);
});

it('does not turn an explicitly excluded point-source warning into local weather risk', async () => {
  const result = await snapshot([
    { ...alert, sourceProvider: 'qweather', content: '高明区气象台发布明城镇雷雨大风黄色预警信号。' },
  ]);
  expect(result.places.find((p) => p.id === yanghe.id)?.weatherAlerts).toEqual([]);
});
