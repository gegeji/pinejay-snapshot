import { expect, it, vi } from 'vitest';
vi.mock('./qweather-source.js', () => ({ fetchQWeatherPeriods: vi.fn() }));
import { fetchQWeatherPeriods } from './qweather-source.js';
import { fetchMapPeriodForecast, weatherForecastDate } from './map-forecast.js';

it('keeps provider period weather and bounds unchanged instead of selecting the strongest hourly phenomenon', async () => {
  const day = {
    key: 'day' as const,
    startAt: '2026-09-19T07:00:00+08:00',
    endAt: '2026-09-19T19:00:00+08:00',
    lowC: 27,
    highC: 35,
    conditionCode: '100',
    conditionText: '晴',
    precipitationMm: 0,
    precipitationProbability: 10,
  };
  vi.mocked(fetchQWeatherPeriods).mockResolvedValue(new Map([['test', [day]]]));
  const result = await fetchMapPeriodForecast([], '2026-09-19', 'Asia/Shanghai');
  expect(result.get('test')).toEqual([{ ...day, label: '白天', hours: 12 }]);
  expect(weatherForecastDate('2026-09-19T00:00:00Z', 'America/Vancouver')).toBe('2026-09-18');
});
