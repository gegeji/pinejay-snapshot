import { describe, expect, it } from 'vitest';

import { parseJmaDailyForecast, parseJmaWarnings } from './jma-source.js';
import { parseKmaWarnings } from './kma-source.js';
import { parseMalaysiaDailyForecast, parseMalaysiaWarnings } from './malaysia-source.js';
import { parseMeteoAlarmWarnings } from './meteoalarm-source.js';
import { parseOpenMeteoDailyForecast } from './open-meteo-source.js';
import type { WeatherAlertAreaRow, WeatherAlertProvider, WeatherProviderConfig } from './types.js';

function area(
  provider: WeatherAlertProvider,
  sourceLocationId: string,
  providerConfig: WeatherProviderConfig = {},
): WeatherAlertAreaRow {
  return {
    agent_group_id: 'weather-agent',
    area_name: `Test ${provider}`,
    source_location_id: sourceLocationId,
    provider,
    latitude: 5.4,
    longitude: 100.3,
    time_zone: null,
    provider_config_json: JSON.stringify(providerConfig),
    created_at: '2026-08-26T00:00:00.000Z',
  };
}

describe('international weather sources', () => {
  it('filters active MET Malaysia warnings for Penang and parses its official forecast', () => {
    const penang = area('met-malaysia', 'St003', { matchTerms: ['Penang', 'Pulau Pinang'] });
    expect(
      parseMalaysiaWarnings(
        [
          {
            warning_issue: { issued: '2026-08-26T08:45:00', title_en: 'Thunderstorm Warning' },
            valid_from: '2026-08-26T08:00:00',
            valid_to: '2026-08-27T00:00:00',
            heading_en: 'FIRST CATEGORY WARNING',
            text_en: 'Thunderstorms and strong winds are expected over Penang and Perak.',
            instruction_en: 'Thunderstorms are expected over land.',
          },
          {
            warning_issue: { issued: '2026-08-20T08:45:00', title_en: 'Expired warning' },
            valid_from: '2026-08-20T08:00:00',
            valid_to: '2026-08-21T00:00:00',
            heading_en: 'EXPIRED',
            text_en: 'Penang',
          },
        ],
        penang,
        new Date('2026-08-26T05:00:00.000Z'),
      ),
    ).toEqual([
      expect.objectContaining({
        areaName: 'Test met-malaysia',
        type: 'Thunderstorm Warning',
        expiresAt: '2026-08-27T00:00:00',
      }),
    ]);
    expect(
      parseMalaysiaDailyForecast(
        [
          {
            location: { location_id: 'St003', location_name: 'Pulau Pinang' },
            date: '2026-08-26',
            morning_forecast: 'Tiada hujan',
            afternoon_forecast: 'Ribut petir',
            night_forecast: 'Hujan',
            min_temp: 25,
            max_temp: 32,
          },
        ],
        penang,
        'https://api.data.gov.my/weather/forecast/',
      ),
    ).toMatchObject({ forecastLocalDate: '2026-08-26', highC: '32', lowC: '25' });
  });

  it('reconstructs current JMA R8 warnings and parses the next official forecast day', () => {
    const tokyo = area('jma', '130000', { forecastAreaCode: '130010' });
    const warnings = parseJmaWarnings(
      [
        {
          reportDatetime: '2026-08-26T05:00:00+09:00',
          headlineText: '東京地方では、雷に注意してください。',
          warning: { class10Items: [{ areaCode: '130010', kinds: [{ code: '14', status: '発表' }] }] },
        },
        {
          reportDatetime: '2026-08-26T06:00:00+09:00',
          headlineText: '強風注意報を解除します。',
          warning: { class10Items: [{ areaCode: '130010', kinds: [{ code: '15', status: '解除' }] }] },
        },
      ],
      { offices: { '130000': { name: '東京都' } }, class10s: { '130010': { name: '東京地方' } } },
      tokyo,
    );
    expect(warnings).toEqual([
      expect.objectContaining({ headline: '東京地方：雷注意報', type: '雷注意報', level: '注意報' }),
    ]);

    expect(
      parseJmaDailyForecast(
        [
          {
            reportDatetime: '2026-08-26T11:00:00+09:00',
            timeSeries: [
              {
                timeDefines: ['2026-08-26T11:00:00+09:00', '2026-08-27T00:00:00+09:00'],
                areas: [
                  {
                    area: { name: '東京地方', code: '130010' },
                    weathers: ['晴れ', 'くもり時々雨'],
                    winds: ['南の風', '北の風'],
                  },
                ],
              },
            ],
          },
          {
            timeSeries: [
              {
                timeDefines: ['2026-08-27T00:00:00+09:00'],
                areas: [{ area: { name: '東京', code: '44132' }, tempsMin: ['24'], tempsMax: ['31'] }],
              },
            ],
          },
        ],
        tokyo,
        'https://www.jma.go.jp/bosai/forecast/data/forecast/130000.json',
      ),
    ).toMatchObject({ forecastLocalDate: '2026-08-27', dayWeather: 'くもり時々雨', highC: '31', lowC: '24' });
  });

  it('extracts matching Jeju warnings from KMA current-warning HTML', () => {
    const jeju = area('kma-web', '제주도', { matchTerms: ['제주도', '제주시', '서귀포시'] });
    const html = `<html><body><table id="current-warnings"><tbody>
      <tr data-type="H" data-level="3"><td>폭염</td><td><span>경보</span></td>
        <td>제주도(제주시북부)</td><td>2026-08-26 11:00</td><td>2026-08-26 13:00</td><td></td></tr>
      <tr><td>호우</td><td>주의보</td><td>서울</td><td>2026-08-26 10:00</td><td>11:00</td><td></td></tr>
    </tbody></table></body></html>`;
    expect(parseKmaWarnings(html, jeju)).toEqual([
      expect.objectContaining({ headline: 'Test kma-web：폭염경보', type: '폭염', level: '경보' }),
    ]);
  });

  it('filters unexpired MeteoAlarm Atom entries by geocode', () => {
    const munich = area('meteoalarm', 'germany', { geocode: 'DE056' });
    const xml = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:cap="urn:oasis:names:tc:emergency:cap:1.2">
      <entry><cap:geocode><valueName>EMMA_ID</valueName><value>DE056</value></cap:geocode>
        <cap:areaDesc>Kreis und Stadt München</cap:areaDesc><cap:event>thunderstorms</cap:event>
        <cap:sent>2026-08-26T05:00:00Z</cap:sent><cap:expires>2026-08-26T07:00:00Z</cap:expires>
        <cap:severity>Minor</cap:severity><cap:status>Actual</cap:status><cap:message_type>Alert</cap:message_type>
        <cap:identifier>alert-1</cap:identifier><title>Yellow Thunderstorm Warning for Munich</title>
        <link type="application/cap+xml" href="https://feeds.meteoalarm.org/api/v1/warnings/1" /></entry>
    </feed>`;
    expect(parseMeteoAlarmWarnings(xml, munich, new Date('2026-08-26T05:30:00Z'))).toEqual([
      expect.objectContaining({ identifier: 'alert-1:DE056', type: 'thunderstorms', level: 'Minor' }),
    ]);
  });

  it('parses a global Open-Meteo forecast without creating alert semantics', () => {
    const singapore = area('open-meteo', '1.3521,103.8198');
    expect(
      parseOpenMeteoDailyForecast(
        {
          timezone: 'Asia/Singapore',
          daily: {
            time: ['2026-08-26'],
            weather_code: [95],
            temperature_2m_max: [32.4],
            temperature_2m_min: [25.2],
            wind_speed_10m_max: [18],
            wind_direction_10m_dominant: [225],
          },
        },
        singapore,
        'https://api.open-meteo.com/v1/forecast',
      ),
    ).toMatchObject({
      sourceProvider: 'open-meteo',
      timeZone: 'Asia/Singapore',
      dayWeather: 'Thunderstorm',
      highC: '32',
      lowC: '25',
      dayWind: 'SW 18 km/h',
    });
  });
});
