import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { getGlobalWeatherPlaces, mergeWeatherPlaces, parseGlobalWeatherPlaces } from './map-global-geography.js';
import { alertGeometryContains, parseAlertGeometry } from './alert-geometry.js';
import { parseMscWarnings } from './msc-source.js';
import { parseMssWarnings } from './mss-source.js';
import { parseMalaysiaWarnings } from './malaysia-source.js';
import { isWeatherProvider, weatherAlertCapability } from './provider-registry.js';
import type { WeatherMapPlace } from './map-types.js';
import type { WeatherAlertAreaRow } from './types.js';

const focus: WeatherMapPlace = {
  id: '坪山',
  name: '坪山区',
  fullName: '广东省深圳市坪山区',
  latitude: 22.7113827,
  longitude: 114.3461882,
  focus: true,
  source: 'registered',
};
const area: WeatherAlertAreaRow = {
  agent_group_id: 'test',
  area_name: 'Vancouver',
  provider: 'msc',
  source_location_id: 'CA',
  latitude: 49.26,
  longitude: -123.12,
  time_zone: 'America/Vancouver',
  provider_config_json: '{}',
  created_at: '',
};

describe('cross-region weather geography', () => {
  it('uses one coastal 읍 locator while retaining its inland boundary identity', () => {
    const elements = [
      { type: 'node', id: 1, lat: 33.46, lon: 126.32, tags: { name: '애월읍', place: 'town' } },
      {
        type: 'relation',
        id: 2,
        center: { lat: 33.42, lon: 126.35 },
        tags: { name: '애월읍', boundary: 'administrative', admin_level: '8' },
      },
    ];
    const places = parseGlobalWeatherPlaces({ elements }, { ...focus, latitude: 33.5, longitude: 126.5 }, 35);
    expect(places).toHaveLength(1);
    expect(places[0]).toMatchObject({
      latitude: 33.46,
      longitude: 126.32,
      adminLevel: '8',
      boundarySource: 'https://www.openstreetmap.org/relation/2',
    });
  });
  it('keeps neighboring same-name towns with distinct sourced identities', () => {
    const a = {
      ...focus,
      id: 'osm:node:1',
      name: 'Same town name',
      fullName: 'Same town name',
      focus: false,
      entityId: 'Q1',
    };
    const b = { ...a, id: 'osm:node:2', latitude: a.latitude + 0.03, entityId: 'Q2' };
    expect(mergeWeatherPlaces(focus, [[a, b]])).toHaveLength(3);
  });
  it('retains Hong Kong within the radius, skips village blocks and deduplicates a node/boundary', () => {
    const node = {
      type: 'node',
      id: 2295984249,
      lat: 22.4946255,
      lon: 114.1382744,
      tags: { name: '粉嶺 Fanling', 'name:zh-Hans': '粉岭', place: 'town' },
    };
    const places = parseGlobalWeatherPlaces(
      {
        elements: [
          node,
          {
            type: 'relation',
            id: 2,
            center: { lat: node.lat, lon: node.lon },
            tags: { ...node.tags, boundary: 'administrative', admin_level: '8' },
          },
          { ...node, id: 3, tags: { name: '某社区', place: 'suburb' } },
          { ...node, id: 4, lat: 21, tags: { name: 'Too far', place: 'town' } },
        ],
      },
      focus,
      35,
    );
    expect(places).toHaveLength(1);
    expect(places[0]).toMatchObject({
      name: '粉岭',
      id: 'osm:node:2295984249',
      coordinateKind: 'place-node',
      adminLevel: '8',
      boundarySource: 'https://www.openstreetmap.org/relation/2',
    });
    expect(mergeWeatherPlaces(focus, [[], places])).toHaveLength(2);
    expect(() => parseGlobalWeatherPlaces({ elements: [], remark: 'runtime error: timeout' }, focus, 35)).toThrow(
      'Incomplete',
    );
  });
  it('preserves locally defined Korean and Singapore division types', () => {
    const elements = [
      {
        type: 'relation',
        id: 1,
        center: { lat: 33.45, lon: 126.4 },
        tags: { name: '애월읍', boundary: 'administrative', admin_level: '8' },
      },
      { type: 'node', id: 2, lat: 33.46, lon: 126.41, tags: { name: '연동', place: 'suburb' } },
      {
        type: 'node',
        id: 3,
        lat: 33.47,
        lon: 126.42,
        tags: { name: 'Planning area fixture', place: 'suburb', admin_level: '6', description: 'Planning Area (URA)' },
      },
      {
        type: 'relation',
        id: 4,
        center: { lat: 33.43, lon: 126.55 },
        tags: { name: '아라동', 'name:zh-Hans': '观音寺', boundary: 'administrative', admin_level: '8' },
      },
    ];
    expect(
      parseGlobalWeatherPlaces({ elements }, { ...focus, latitude: 33.5, longitude: 126.5 }, 35)
        .map((p) => p.divisionType)
        .sort(),
    ).toEqual(['kr:동', 'kr:동', 'kr:읍', 'planning-area'].sort());
    expect(
      parseGlobalWeatherPlaces({ elements }, { ...focus, latitude: 33.5, longitude: 126.5 }, 35).find(
        (p) => p.id === 'osm:relation:4',
      )?.name,
    ).toBe('아라동');
  });
  it('caches the discovered set by coordinates and radius, independently of weather providers', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'weather-geography-'));
    const fetchHttp = vi.fn(async () => new Response(JSON.stringify({ elements: [] }), { status: 200 }));
    try {
      await getGlobalWeatherPlaces(focus, 35, { cacheRoot: root, fetchHttp });
      await getGlobalWeatherPlaces({ ...focus, name: 'Renamed' }, 35, { cacheRoot: root, fetchHttp });
      expect(fetchHttp).toHaveBeenCalledTimes(1);
      await getGlobalWeatherPlaces(focus, 36, { cacheRoot: root, fetchHttp });
      expect(fetchHttp).toHaveBeenCalledTimes(2);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('official warning scope', () => {
  const geometry = parseAlertGeometry({
    type: 'Polygon',
    coordinates: [
      [
        [-124, 49],
        [-123, 49],
        [-123, 50],
        [-124, 50],
        [-124, 49],
      ],
      [
        [-123.8, 49.2],
        [-123.6, 49.2],
        [-123.6, 49.4],
        [-123.8, 49.4],
        [-123.8, 49.2],
      ],
    ],
  });
  it('checks the official polygon and holes, not merely the bounding box', () => {
    expect(alertGeometryContains(geometry, { latitude: 49.1, longitude: -123.1 })).toBe(true);
    expect(alertGeometryContains(geometry, { latitude: 49.3, longitude: -123.7 })).toBe(false);
    expect(alertGeometryContains(geometry, { latitude: 49.3, longitude: -122.9 })).toBe(false);
    expect(() => parseAlertGeometry({ type: 'Polygon', coordinates: [] })).toThrow();
  });
  it('preserves Canadian official risk color and rejects expired, cancelled or partial data', () => {
    const feature = {
      id: 'alert-1',
      geometry,
      properties: {
        alert_name_en: 'rainfall warning',
        risk_colour_en: 'orange',
        feature_name_en: 'Metro Vancouver',
        publication_datetime: '2026-09-14T01:00:00Z',
        expiration_datetime: '2026-09-14T05:00:00Z',
        status_en: 'issued',
      },
    };
    const now = new Date('2026-09-14T02:00:00Z');
    const raw = { type: 'FeatureCollection', features: [feature] };
    expect(parseMscWarnings(raw, area, now)[0]).toMatchObject({ level: 'orange', geometry });
    expect(parseMscWarnings(raw, area, new Date('2026-09-15T00:00:00Z'))).toEqual([]);
    expect(
      parseMscWarnings(
        { ...raw, features: [{ ...feature, properties: { ...feature.properties, status_en: 'ended' } }] },
        area,
        now,
      ),
    ).toEqual([]);
    expect(() => parseMscWarnings({ ...raw, numberMatched: 2 }, area, now)).toThrow('truncated');
  });
  it('takes only the MSS displayed local heavy-rain warning, without inventing severity', () => {
    const data = [
      {
        warnings: [
          { module: 'H', id: 1, show: true, content: '<b>Heavy thundery showers</b> over southern Singapore.' },
          { module: 'H', id: 2, show: false, content: 'old' },
          { module: 'T', id: 3, show: true, content: 'Regional cyclone' },
        ],
        advs: [{ module: 'H', id: 4, content: 'Forecast' }],
      },
    ];
    expect(parseMssWarnings(data, { ...area, area_name: 'Singapore', provider: 'mss' })).toEqual([
      expect.objectContaining({
        identifier: 'mss:H:1',
        type: 'Thunderstorm',
        level: null,
        content: 'Heavy thundery showers over southern Singapore.',
      }),
    ]);
    expect(parseMssWarnings([], area)).toEqual([]);
    expect(() => parseMssWarnings({}, area)).toThrow();
  });
  it('does not turn Penang waters into a George Town land warning', () => {
    const warning = {
      warning_issue: { issued: '2026-09-14T08:50:00', title_en: 'Strong Winds and Rough Seas Warning' },
      valid_to: '2026-09-14T13:00:00',
      heading_en: 'Warning on Strong Wind and Rough Seas',
      text_en: 'Thunderstorms over the waters of Penang.',
    };
    expect(
      parseMalaysiaWarnings(
        [warning],
        { ...area, provider: 'met-malaysia', area_name: '乔治市', provider_config_json: '{"matchTerms":["Penang"]}' },
        new Date('2026-09-14T02:00:00Z'),
      ),
    ).toEqual([]);
  });
  it('exposes both new official providers without upgrading the explicit forecast-only fallback', () => {
    for (const provider of ['msc', 'mss'] as const) {
      expect(isWeatherProvider(provider)).toBe(true);
      expect(weatherAlertCapability(provider)).toBe('official');
    }
    expect(weatherAlertCapability('open-meteo')).toBe('forecast-only');
  });
});
