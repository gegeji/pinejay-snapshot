import { describe, expect, it } from 'vitest';
import { parseQWeatherHourly, parseQWeatherPeriods, parseQWeatherWarnings } from './qweather-source.js';
import type { WeatherAlertAreaRow } from './types.js';
import shenzhen from './__fixtures__/shenzhen-20261002.json' with { type: 'json' };

const area: WeatherAlertAreaRow = {
  agent_group_id: 'test',
  area_name: '高明区',
  provider: 'china-weather',
  source_location_id: '101280804',
  latitude: 22.9,
  longitude: 112.89,
  time_zone: 'Asia/Shanghai',
  provider_config_json: '{}',
  created_at: '',
};
const period = (start: string, end: string, text: string, code: string) => ({
  forecastStartTime: start,
  forecastEndTime: end,
  condition: { text, code },
  temperatureMin: { value: 27, unit: '°C' },
  temperatureMax: { value: 35, unit: '°C' },
});

describe('QWeather native forecasts', () => {
  it('rejects an explicit off-district warning while retaining partial and whole-district weather risks', () => {
    const alerts = ['96', '111', '104'].map((id) => {
      const source = shenzhen[id as keyof typeof shenzhen];
      return {
        id,
        messageType: { code: 'alert' },
        issuedTime: '2026-10-02T00:00:00Z',
        expireTime: '2026-10-03T00:00:00Z',
        headline: `深圳市气象台发布${source.type}${source.level}预警`,
        description: source.content,
        eventType: { name: source.type },
        color: { code: source.level === '橙色' ? 'orange' : 'yellow' },
      };
    });
    const result = parseQWeatherWarnings(
      { metadata: {}, alerts },
      { ...area, area_name: '广东省深圳市坪山区' },
      Date.parse('2026-10-02T12:00:00Z'),
    );
    expect(result.map((alert) => alert.identifier)).toEqual(['qweather:111', 'qweather:104']);
  });
  it('preserves native day/night conditions and 07/19 boundaries without selecting hourly rain', () => {
    const result = parseQWeatherPeriods(
      {
        days: [
          {
            daytime: period('2026-09-19T07:00:00+08:00', '2026-09-19T19:00:00+08:00', '晴', '100'),
            nighttime: period('2026-09-19T19:00:00+08:00', '2026-09-20T07:00:00+08:00', '多云', '101'),
          },
        ],
      },
      '2026-09-19',
      'Asia/Shanghai',
    );
    expect(result.map((p) => [p.key, p.conditionText, p.conditionCode])).toEqual([
      ['day', '晴', '100'],
      ['night', '多云', '101'],
    ]);
    expect(result[0].startAt).toBe('2026-09-19T07:00:00+08:00');
    expect(result[1].endAt).toBe('2026-09-20T07:00:00+08:00');
    expect(() => parseQWeatherPeriods({ days: [] }, '2026-09-19', 'Asia/Shanghai')).toThrow('cover');
  });
  it('rejects malformed warnings, honors explicit empty and ignores cancelled or expired bulletins', () => {
    expect(() => parseQWeatherWarnings({ metadata: {} }, area)).toThrow('array');
    expect(() => parseQWeatherWarnings({ metadata: {}, alerts: [null] }, area)).toThrow('object');
    expect(parseQWeatherWarnings({ metadata: { zeroResult: true } }, area)).toEqual([]);
    expect(parseQWeatherWarnings({ metadata: {}, alerts: [{ messageType: { code: 'cancel' } }] }, area)).toEqual([]);
    const alert = {
      id: 'test',
      messageType: { code: 'alert' },
      issuedTime: '2026-09-18T00:00:00Z',
      expireTime: '2026-09-20T00:00:00Z',
      headline: '高温黄色预警',
      description: '高温预警正文',
      eventType: { name: '高温', code: '1009' },
      color: { code: 'yellow' },
    };
    const raw = { metadata: {}, alerts: [alert] };
    expect(parseQWeatherWarnings(raw, area, Date.parse('2026-09-19T00:00:00Z'))[0]).toMatchObject({
      headline: alert.headline,
      identifier: 'qweather:test',
      coverage: 'local',
      type: '高温',
      level: '黄色',
    });
    expect(parseQWeatherWarnings(raw, area, Date.parse('2026-09-21T00:00:00Z'))).toEqual([]);
  });
});

describe('QWeather rain and hourly forecast', () => {
  it("reads each period's rain amount and probability, and leaves them null when absent", () => {
    const rainy = {
      ...period('2026-11-14T07:00:00+08:00', '2026-11-14T19:00:00+08:00', '雷阵雨', '302'),
      precipitation: { amount: { value: 28.4, unit: 'mm' }, type: 'rain', probability: 0.99 },
    };
    const [day, night] = parseQWeatherPeriods(
      {
        days: [
          {
            daytime: rainy,
            nighttime: period('2026-11-14T19:00:00+08:00', '2026-11-15T07:00:00+08:00', '多云', '151'),
          },
        ],
      },
      '2026-11-14',
      'Asia/Shanghai',
    );
    expect([day.precipitationMm, day.precipitationProbability]).toEqual([28.4, 99]);
    expect([night.precipitationMm, night.precipitationProbability]).toEqual([null, null]);
  });

  it('stamps each hour at its end and converts units, probability to percent', () => {
    const [first, second] = parseQWeatherHourly({
      hours: [
        {
          forecastTime: '2026-11-14T06:00Z',
          condition: { text: '雷阵雨', code: '302' },
          temperature: { value: 24, unit: '°C' },
          precipitation: { amount: { value: 3.2, unit: 'mm' }, probability: 0.8, type: 'rain' },
          uvIndex: 2,
          windGust: { value: 10, unit: 'm/s' },
          visibility: { value: 8, unit: 'km' },
        },
        { forecastTime: '2026-11-14T07:00Z', condition: { text: '阴', code: '104' } },
      ],
    });
    expect(first).toEqual({
      endsAt: '2026-11-14T07:00:00.000Z',
      temperatureC: 24,
      conditionCode: '302',
      precipitationMm: 3.2,
      precipitationProbability: 80,
      uvIndex: 2,
      gustKmh: 36,
      visibilityM: 8000,
    });
    expect([second.precipitationMm, second.precipitationProbability, second.gustKmh]).toEqual([null, null, null]);
    expect(() => parseQWeatherHourly({ hours: [] })).toThrow('no hours');
    expect(() => parseQWeatherHourly({ hours: [{ forecastTime: 'yesterday' }] })).toThrow();
  });
});
