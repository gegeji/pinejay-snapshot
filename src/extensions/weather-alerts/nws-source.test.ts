import { describe, expect, it } from 'vitest';

import { parseNwsAlerts, parseNwsDailyForecast, parseNwsPointMetadata } from './nws-source.js';
import type { WeatherAlertAreaRow } from './types.js';

const AREA: WeatherAlertAreaRow = {
  agent_group_id: 'weather-agent',
  area_name: '美国马萨诸塞州波士顿 Waterfront/Seaport',
  source_location_id: '42.3503,-71.0424',
  provider: 'nws',
  latitude: 42.3503,
  longitude: -71.0424,
  time_zone: 'America/New_York',
  provider_config_json: '{}',
  created_at: '2026-08-26T00:00:00.000Z',
};

describe('NWS official source parsing', () => {
  it('validates point metadata and keeps only an official forecast URL', () => {
    expect(
      parseNwsPointMetadata({
        properties: {
          timeZone: 'America/New_York',
          forecast: 'https://api.weather.gov/gridpoints/BOX/72,101/forecast',
          relativeLocation: { properties: { city: 'Boston', state: 'MA' } },
        },
      }),
    ).toEqual({
      city: 'Boston',
      state: 'MA',
      timeZone: 'America/New_York',
      forecastUrl: 'https://api.weather.gov/gridpoints/BOX/72,101/forecast',
    });
  });

  it('normalizes active CAP-derived alert fields', () => {
    expect(
      parseNwsAlerts(
        {
          features: [
            {
              id: 'https://api.weather.gov/alerts/urn:oid:test',
              properties: {
                id: 'urn:oid:test',
                event: 'Severe Thunderstorm Warning',
                headline: 'Severe Thunderstorm Warning issued for Boston',
                severity: 'Severe',
                sent: '2026-08-26T12:00:00-04:00',
                ends: '2026-08-26T13:00:00-04:00',
                description: 'Damaging winds are possible.',
                instruction: 'Move indoors.',
                references: [],
              },
            },
          ],
        },
        AREA.area_name,
      ),
    ).toEqual([
      expect.objectContaining({
        areaName: AREA.area_name,
        identifier: 'urn:oid:test',
        type: 'Severe Thunderstorm Warning',
        level: 'Severe',
        content: 'Damaging winds are possible.\n\nMove indoors.',
        sourceUrl: 'https://api.weather.gov/alerts/urn:oid:test',
        issuedAt: '2026-08-26T12:00:00-04:00',
        expiresAt: '2026-08-26T13:00:00-04:00',
        sourceTimes: {
          issued: '2026-08-26T12:00:00-04:00',
          effective: null,
          ends: '2026-08-26T13:00:00-04:00',
          expires: null,
        },
      }),
    ]);
  });

  it('converts the upcoming official day/night forecast to Celsius with its local date', () => {
    expect(
      parseNwsDailyForecast(
        {
          properties: {
            updated: '2026-08-26T08:00:00+00:00',
            periods: [
              {
                isDaytime: true,
                startTime: '2026-08-27T06:00:00-04:00',
                temperature: 77,
                temperatureUnit: 'F',
                shortForecast: 'Sunny',
                windDirection: 'SW',
                windSpeed: '5 mph',
              },
              {
                isDaytime: false,
                startTime: '2026-08-27T18:00:00-04:00',
                temperature: 59,
                temperatureUnit: 'F',
                shortForecast: 'Partly Cloudy',
                windDirection: 'W',
                windSpeed: '3 mph',
              },
            ],
          },
        },
        AREA,
        'https://api.weather.gov/gridpoints/BOX/72,101/forecast',
      ),
    ).toMatchObject({
      sourceProvider: 'nws',
      forecastLocalDate: '2026-08-27',
      timeZone: 'America/New_York',
      highC: '25',
      lowC: '15',
      dayWeather: 'Sunny',
      nightWeather: 'Partly Cloudy',
    });
  });
});
