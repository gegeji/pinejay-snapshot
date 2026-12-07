import { describe, expect, it } from 'vitest';

import { validateWeatherLocation, weatherAlertCapability } from './provider-registry.js';
import type { WeatherAlertLocationInput } from './types.js';

describe('weather provider capabilities', () => {
  it('marks only the global fallback as forecast-only', () => {
    expect(weatherAlertCapability('open-meteo')).toBe('forecast-only');
    for (const provider of ['china-weather', 'nws', 'met-malaysia', 'jma', 'kma-web', 'meteoalarm'] as const) {
      expect(weatherAlertCapability(provider)).toBe('official');
    }
  });
});

const UPSTREAM: Record<string, unknown> = {
  'https://www.jma.go.jp/bosai/warning/data/r8/130000.json': [],
  'https://www.jma.go.jp/bosai/common/const/area.json': {
    offices: { '130000': { name: '東京都' } },
    class10s: { '130010': { name: '東京地方' } },
  },
  'https://www.jma.go.jp/bosai/forecast/data/forecast/130000.json': [
    {
      reportDatetime: '2026-08-26T11:00:00+09:00',
      timeSeries: [
        {
          timeDefines: ['2026-08-27T00:00:00+09:00'],
          areas: [{ area: { name: '東京地方', code: '130010' }, weathers: ['晴れ'], winds: ['南の風'] }],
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
  'https://api.data.gov.my/weather/warning/?limit=1000': [],
  'https://api.data.gov.my/weather/forecast/?contains=St003%40location__location_id&limit=14': [
    {
      location: { location_id: 'St003', location_name: 'Pulau Pinang' },
      date: '2026-08-26',
      min_temp: 25,
      max_temp: 32,
    },
  ],
};

function upstream() {
  const requested: string[] = [];
  const fetchHttp = (async (url: string | URL | Request) => {
    const key = String(url);
    requested.push(key);
    if (!(key in UPSTREAM)) throw new Error(`unexpected upstream request ${key}`);
    return new Response(JSON.stringify(UPSTREAM[key]), { status: 200 });
  }) as typeof fetch;
  return { requested, deps: { fetchHttp } };
}

const CODE_ONLY_PROVIDERS: { name: string; input: WeatherAlertLocationInput; coordinates: [number, number] }[] = [
  {
    name: 'JMA',
    input: { areaName: '東京地方', provider: 'jma', sourceLocationId: '130000' },
    coordinates: [35.68, 139.76],
  },
  {
    name: 'MET Malaysia',
    input: {
      areaName: '乔治市',
      provider: 'met-malaysia',
      sourceLocationId: 'St003',
      providerConfig: { matchTerms: ['Penang', 'Pulau Pinang'] },
    },
    coordinates: [5.41, 100.33],
  },
];

describe('registration of providers keyed by an official code', () => {
  for (const { name, input, coordinates } of CODE_ONLY_PROVIDERS) {
    it(`rejects a ${name} place without coordinates before asking upstream`, async () => {
      const { requested, deps } = upstream();
      await expect(validateWeatherLocation(input, deps)).rejects.toThrow(/latitude/);
      await expect(validateWeatherLocation({ ...input, latitude: coordinates[0] }, deps)).rejects.toThrow(/longitude/);
      await expect(
        validateWeatherLocation({ ...input, latitude: 91, longitude: coordinates[1] }, deps),
      ).rejects.toThrow(/latitude/);
      expect(requested).toEqual([]);
    });

    it(`keeps the coordinates of a ${name} place`, async () => {
      const { deps } = upstream();
      const [latitude, longitude] = coordinates;
      await expect(validateWeatherLocation({ ...input, latitude, longitude }, deps)).resolves.toMatchObject({
        latitude,
        longitude,
        sourceLocationId: input.sourceLocationId,
      });
    });
  }
});
