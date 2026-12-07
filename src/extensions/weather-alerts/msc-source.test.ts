import { expect, it, vi } from 'vitest';
import { fetchMscWarnings } from './msc-source.js';
import type { WeatherAlertAreaRow } from './types.js';

vi.mock('./map-geography.js', () => ({
  getWeatherNeighborhood: async () => ({
    focus: { latitude: 49.26, longitude: -123.12 },
    places: [
      { latitude: 49.26, longitude: -123.12 },
      { latitude: 49.1, longitude: -123.5 },
    ],
  }),
}));

it('classifies a polygon covering only a neighboring town as nearby, not a local warning', async () => {
  const area = {
    area_name: 'Vancouver',
    latitude: 49.26,
    longitude: -123.12,
    provider_config_json: '{}',
    provider: 'msc',
  } as WeatherAlertAreaRow;
  const feature = {
    id: 'neighbor',
    geometry: {
      type: 'Polygon',
      coordinates: [
        [
          [-123.6, 49],
          [-123.4, 49],
          [-123.4, 49.2],
          [-123.6, 49.2],
          [-123.6, 49],
        ],
      ],
    },
    properties: {
      alert_name_en: 'rainfall warning',
      risk_colour_en: 'yellow',
      status_en: 'issued',
      publication_datetime: '2026-09-14T00:00:00Z',
      expiration_datetime: '2099-01-01T00:00:00Z',
    },
  };
  const fetchHttp = vi.fn(async () => new Response(JSON.stringify({ type: 'FeatureCollection', features: [feature] })));
  expect(await fetchMscWarnings(area, { fetchHttp })).toEqual([expect.objectContaining({ coverage: 'nearby' })]);
});
