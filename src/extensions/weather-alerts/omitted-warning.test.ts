import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { gcj02ToWgs84 } from '../geo/coordinates.js';
import type { Gcj02Coord } from '../geo/coordinates.js';
import { buildWeatherMapSnapshot } from './map-renderer.js';
import * as geography from './map-geography.js';
import * as currentWeather from './map-weather.js';
import { weatherCoverageZoom } from './assets/visuals.mjs';
import fixture from './fixtures/omitted-warning-sample.json' with { type: 'json' };
import type { WeatherNeighborhood, WeatherMapPlace } from './map-types.js';
import type { NormalizedWeatherAlert, WeatherAlertAreaRow } from './types.js';

const project = (place: WeatherMapPlace, zoom: number) => {
  const mercatorY = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
  const scale = 512 * 2 ** zoom;
  return {
    x: 450 + ((place.longitude - fixture.neighborhood.focus.longitude) / 360) * scale,
    y: 560 - ((mercatorY(place.latitude) - mercatorY(fixture.neighborhood.focus.latitude)) / (2 * Math.PI)) * scale,
  };
};

describe('Oracle Nansha omitted warning regression', () => {
  it('reproduces the clipped locator of a neighbouring district and retains all bulletins after fitting coverage', async () => {
    const geo = vi
      .spyOn(geography, 'getWeatherNeighborhood')
      .mockResolvedValue(fixture.neighborhood as WeatherNeighborhood);
    const locator = vi.spyOn(geography, 'locateWeatherAdministrativeArea').mockImplementation(async (fullName) => ({
      id: `warning:${fullName}`,
      name: fullName.slice(-3),
      fullName,
      ...gcj02ToWgs84(
        (fullName.endsWith('戊岭区')
          ? fixture.neighbourLocatorGcj02
          : fullName.endsWith('乙岭区')
            ? { longitude: 123.293197, latitude: 25.805413 }
            : { longitude: 123.383917, latitude: 25.93756 }) as Gcj02Coord,
      ),
      source: 'Amap administrative geocode, WGS-84',
    }));
    const weather = vi
      .spyOn(currentWeather, 'fetchMapCurrentWeather')
      .mockImplementation(
        async (places) =>
          new Map(
            places.map((p) => [p.id, { temperatureC: 27, code: 0, time: fixture.provenance.observedAt, isDay: true }]),
          ),
      );
    try {
      const snapshot = await buildWeatherMapSnapshot({
        area: {
          area_name: fixture.neighborhood.focus.fullName,
          provider: 'china-weather',
          provider_config_json: '{"nearbyRadiusKm":35}',
        } as WeatherAlertAreaRow,
        alerts: fixture.alerts as NormalizedWeatherAlert[],
        observedAt: fixture.provenance.observedAt,
      });
      expect(locator).toHaveBeenCalledWith('示例省甲岭市戊岭区');
      const orange = snapshot.places.find((p) => p.id === 'warning:示例省甲岭市戊岭区')!;
      expect(orange.alerts.map((a) => a.identifier)).toContain('99011241600000_20261001172139');
      expect(project(orange, 9.85).y).toBeLessThan(112);
      const html = fs.readFileSync(new URL('./assets/map.html', import.meta.url), 'utf8');
      const { selectWeatherMarkers } = await import(new URL('./assets/visuals.mjs', import.meta.url).href);
      const source = html.match(/const visible = markers\.filter[\s\S]*?(?=for \(const \{ node \} of markers\))/)![0];
      const select = new Function('markers', 'budget', 'map', 'selectWeatherMarkers', source + '\nreturn selected;');
      const selectedAt = (zoom: number) =>
        select(
          snapshot.places.map((p) => ({ p })),
          18,
          { project: ([longitude, latitude]: number[]) => project({ longitude, latitude } as WeatherMapPlace, zoom) },
          selectWeatherMarkers,
        ) as Array<{ p: typeof orange }>;
      const missing = (selected: Array<{ p: typeof orange }>) =>
        snapshot.alerts.filter((a) => !selected.some(({ p }) => p.alerts.some((b) => a.identifier === b.identifier)));
      expect(selectedAt(9.85)).toHaveLength(18);
      expect(missing(selectedAt(9.85)).map((a) => a.identifier)).toEqual(['99011241600000_20261001172139']);
      const zoom = weatherCoverageZoom(snapshot.places, 9.85, (p) => project(p, 9.85));
      expect(zoom).toBeLessThan(9.85);
      expect(missing(selectedAt(zoom))).toEqual([]);
      const visible = snapshot.places.filter((p) => {
        const a = project(p, zoom);
        return a.x >= 16 && a.x <= 884 && a.y >= 112 && a.y <= 1070;
      });
      for (const budget of [0, 5, 8, 18]) {
        expect(
          missing(
            selectWeatherMarkers(
              visible.map((p) => ({ p })),
              budget,
              (p: WeatherMapPlace) => project(p, zoom),
            ),
          ),
        ).toEqual([]);
      }
    } finally {
      geo.mockRestore();
      locator.mockRestore();
      weather.mockRestore();
    }
  });

  it('keeps the existing zoom when any representative of each warning is already inside', () => {
    const places = [
      { alerts: [{ file: 'a' }], point: { x: 450, y: 560 } },
      { alerts: [{ file: 'a' }], point: { x: 450, y: -800 } },
      { alerts: [], point: { x: -5000, y: -5000 } },
    ];
    expect(weatherCoverageZoom(places, 9.85, (p) => p.point)).toBe(9.85);
    expect(weatherCoverageZoom([], 9.85, () => ({ x: 0, y: 0 }))).toBe(9.85);
  });
});
