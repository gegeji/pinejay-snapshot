import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { resolveWarningPlaceIdentity } from './map-geography.js';
import { coversWeatherPlace } from './map-coverage.js';
import { wgs84ToGcj02Local, type Wgs84Coord } from '../geo/coordinates.js';
import records from './__fixtures__/shenzhen-20261002.json' with { type: 'json' };
import type { NormalizedWeatherAlert } from './types.js';

const place = {
  id: 'osm:node:7092399308',
  name: '石井街道',
  fullName: '石井街道',
  latitude: 22.6878892,
  longitude: 114.3772608,
  source: 'https://www.openstreetmap.org/node/7092399308',
};
const alert = records['111'] as unknown as NormalizedWeatherAlert;

it('verifies a named OSM street against its official administrative query and preserves its point', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'weather-identity-'));
  const point = wgs84ToGcj02Local(place as unknown as Wgs84Coord);
  const queries: string[] = [];
  try {
    const result = await resolveWarningPlaceIdentity(place, [alert], {
      cacheRoot: root,
      amapKey: 'fixture',
      fetchHttp: async (input) => {
        queries.push(new URL(String(input)).searchParams.get('address')!);
        return new Response(
          JSON.stringify({
            status: '1',
            geocodes: [
              {
                province: '广东省',
                city: '深圳市',
                district: '坪山区',
                level: '乡镇',
                formatted_address: '广东省深圳市坪山区石井街道',
                location: `${point.longitude},${point.latitude}`,
              },
            ],
          }),
        );
      },
    });
    expect(queries).toEqual(['广东省深圳市坪山区石井街道']);
    expect(result).toMatchObject({ ...place, fullName: '广东省深圳市坪山区石井街道', district: '坪山区' });
    expect(coversWeatherPlace(alert, result)).toBe('covered');
    expect(place.fullName).toBe('石井街道');
    const remote = await resolveWarningPlaceIdentity({ ...place, latitude: 23.2 }, [alert], {
      cacheRoot: root,
      amapKey: 'fixture',
      fetchHttp: async () => {
        throw new Error('must use cached lookup');
      },
    });
    expect(remote.fullName).toBe('石井街道');
    const unrelated = await resolveWarningPlaceIdentity({ ...place, name: '同名街道', fullName: '同名街道' }, [alert], {
      fetchHttp: async () => {
        throw new Error('must not look up unmentioned places');
      },
    });
    expect(unrelated.fullName).toBe('同名街道');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
