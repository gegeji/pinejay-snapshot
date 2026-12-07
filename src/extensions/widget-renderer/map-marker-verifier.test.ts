import { describe, expect, test } from 'vitest';
import { gcj02ToWgs84, wgs84ToGcj02Local, type Wgs84Coord } from '../geo/coordinates.js';
import { verifyMapMarkers } from './map-marker-verifier.js';

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const iccClaim = {
  placeId: 'icc-jeju',
  intendedName: 'ICC Jeju',
  aliases: ['International Convention Center Jeju'],
  longitude: 126.4244958917,
  latitude: 33.2412740186,
  crs: 'WGS-84' as const,
  countryCode: 'KR',
  sourceUrl: 'https://data.visitkorea.or.kr/linkedview/130877',
  sourceLongitude: 126.4244958917,
  sourceLatitude: 33.2412740186,
  sourceCrs: 'WGS-84' as const,
  expectedReferentClass: 'land' as const,
};

describe('verifyMapMarkers', () => {
  test('passes an exact global POI within the frozen default tolerance', async () => {
    const fetchImpl = async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/search')) {
        return response([
          { name: 'International Convention Center Jeju', lon: '126.4244958917', lat: '33.2412740186' },
        ]);
      }
      return response({ name: 'ICC Jeju', display_name: 'ICC Jeju, Seogwipo, Republic of Korea' });
    };
    const receipt = await verifyMapMarkers([iccClaim], {
      fetchImpl: fetchImpl as typeof fetch,
      nominatimMinIntervalMs: 0,
    });
    expect(receipt.status).toBe('pass');
    expect(receipt.checks[0]).toEqual(
      expect.objectContaining({
        verdict: 'pass',
        provider: 'nominatim',
        providerCrs: 'WGS-84',
        nameMatch: true,
      }),
    );
    expect(receipt.checks[0].distanceM).toBeLessThan(1);
  });

  test('fails the historical open-water ICC marker by distance', async () => {
    const fetchImpl = async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/search')) {
        return response([{ name: 'ICC Jeju', lon: '126.4244958917', lat: '33.2412740186' }]);
      }
      return response({ name: 'ICC Jeju', display_name: 'ICC Jeju, Seogwipo' });
    };
    const receipt = await verifyMapMarkers([{ ...iccClaim, longitude: 126.407, latitude: 33.2402 }], {
      fetchImpl: fetchImpl as typeof fetch,
      nominatimMinIntervalMs: 0,
    });
    expect(receipt.status).toBe('fail');
    expect(receipt.checks[0].reason).toBe('distance-exceeded');
    expect(receipt.checks[0].distanceM).toBeGreaterThan(1_500);
  });

  test('provider failure remains visible cannot-determine', async () => {
    const receipt = await verifyMapMarkers([iccClaim], {
      fetchImpl: (async () => {
        throw new Error('offline');
      }) as typeof fetch,
      nominatimMinIntervalMs: 0,
    });
    expect(receipt.status).toBe('cannot-determine');
    expect(receipt.checks[0].reason).toBe('provider-unavailable');
  });

  test('an HTTP-200 non-array /search body yields cannot-determine, not a thrown receipt', async () => {
    const fetchImpl = async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/search')) return response({ error: 'Unable to geocode' });
      return response({ name: 'ICC Jeju', display_name: 'ICC Jeju, Seogwipo' });
    };
    const receipt = await verifyMapMarkers([iccClaim], {
      fetchImpl: fetchImpl as typeof fetch,
      nominatimMinIntervalMs: 0,
    });
    expect(receipt.status).toBe('cannot-determine');
    expect(receipt.checks[0].reason).toBe('provider-unavailable');
  });

  test('one claim with a non-array /search body does not discard the other claims checks', async () => {
    const fetchImpl = async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/search')) {
        return url.searchParams.get('q')?.startsWith('Broken')
          ? response({ error: 'Unable to geocode' })
          : response([{ name: 'International Convention Center Jeju', lon: '126.4244958917', lat: '33.2412740186' }]);
      }
      return response({ name: 'ICC Jeju', display_name: 'ICC Jeju, Seogwipo, Republic of Korea' });
    };
    const receipt = await verifyMapMarkers(
      [iccClaim, { ...iccClaim, placeId: 'broken', intendedName: 'Broken Place', aliases: [] }],
      { fetchImpl: fetchImpl as typeof fetch, nominatimMinIntervalMs: 0 },
    );
    expect(receipt.checks).toHaveLength(2);
    expect(receipt.checks[0].verdict).toBe('pass');
    expect(receipt.checks[1].verdict).toBe('cannot-determine');
  });

  test('mainland path crosses each datum boundary once and passes an independent WGS control', async () => {
    const marker = { longitude: 110.3617, latitude: 21.27 } as Wgs84Coord;
    const gcj = wgs84ToGcj02Local(marker);
    const location = `${gcj.longitude},${gcj.latitude}`;
    const fetchImpl = async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/coordinate/convert')) return response({ status: '1', locations: location });
      if (url.pathname.endsWith('/geocode/geo')) {
        return response({ status: '1', geocodes: [{ location, level: '兴趣点' }] });
      }
      if (url.hostname === 'restapi.amap.com') {
        return response({
          status: '1',
          regeocode: { formatted_address: '古码头遗址区', pois: [{ name: '古码头遗址区' }], addressComponent: {} },
        });
      }
      return response({ display_name: 'Wuyi Road, Chikan, Zhanjiang' });
    };
    const receipt = await verifyMapMarkers(
      [
        {
          placeId: 'ancient-pier',
          intendedName: '古码头遗址区',
          longitude: marker.longitude,
          latitude: marker.latitude,
          crs: 'WGS-84',
          countryCode: 'CN',
          sourceUrl: 'https://m.gdzjdaily.com.cn/p/2850915.html',
          expectedReferentClass: 'land',
        },
      ],
      { amapApiKey: 'test-key', fetchImpl: fetchImpl as typeof fetch, nominatimMinIntervalMs: 0 },
    );
    expect(receipt.status).toBe('pass');
    expect(receipt.checks[0].conversionPath).toEqual([
      'wgs84-to-gcj02:amap-v3',
      'gcj02-to-wgs84:nanoclaw-iterative-v1',
    ]);
    expect(receipt.checks[0].distanceM).toBeLessThan(2);
    expect(gcj02ToWgs84(gcj).longitude).toBeCloseTo(marker.longitude, 5);
  });

  test('mainland verification without a host key cannot self-certify', async () => {
    const receipt = await verifyMapMarkers([
      {
        placeId: 'cn',
        intendedName: '测试点',
        longitude: 110,
        latitude: 21,
        crs: 'WGS-84',
        countryCode: 'CN',
        sourceUrl: 'https://example.test',
      },
    ]);
    expect(receipt.status).toBe('cannot-determine');
    expect(receipt.checks[0].reason).toBe('provider-unavailable');
  });

  test('a tight sourceAccuracyM does not shrink the tolerance when comparing against a provider centroid, not a precise source point', async () => {
    const claim = {
      placeId: 'centroid-fallback',
      intendedName: 'Provider Centroid Place',
      longitude: 126.5,
      latitude: 33.24,
      crs: 'WGS-84' as const,
      countryCode: 'KR',
      sourceUrl: 'https://example.test/centroid-fallback',
      sourceAccuracyM: 5,
      locationToleranceM: 200,
      expectedReferentClass: 'land' as const,
    };
    const fetchImpl = async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/search')) {
        return response([{ name: 'Provider Centroid Place', lon: '126.500537', lat: '33.24' }]);
      }
      return response({ name: 'Provider Centroid Place', display_name: 'Provider Centroid Place, KR' });
    };
    const receipt = await verifyMapMarkers([claim], {
      fetchImpl: fetchImpl as typeof fetch,
      nominatimMinIntervalMs: 0,
    });
    expect(receipt.checks[0].distanceM).toBeGreaterThan(5);
    expect(receipt.checks[0].distanceM).toBeLessThan(200);
    expect(receipt.checks[0].toleranceM).toBe(200);
    expect(receipt.status).toBe('pass');
    expect(receipt.checks[0].reason).toBe('verified');
  });

  test('a claimed precise source point cannot self-certify a marker the provider places somewhere else', async () => {
    const wrongPoint = { longitude: 126.6, latitude: 33.4 };
    const truePoint = { longitude: 126.4244958917, latitude: 33.2412740186 };
    const claim = {
      placeId: 'self-certify-icc',
      intendedName: 'ICC Jeju',
      longitude: wrongPoint.longitude,
      latitude: wrongPoint.latitude,
      crs: 'WGS-84' as const,
      countryCode: 'KR',
      sourceUrl: 'https://data.visitkorea.or.kr/linkedview/130877',
      sourceLongitude: wrongPoint.longitude,
      sourceLatitude: wrongPoint.latitude,
      sourceCrs: 'WGS-84' as const,
      expectedReferentClass: 'land' as const,
    };
    const fetchImpl = async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/search')) {
        return response([{ name: 'ICC Jeju', lon: String(truePoint.longitude), lat: String(truePoint.latitude) }]);
      }
      return response({ name: 'ICC Jeju', display_name: 'ICC Jeju, Seogwipo, Republic of Korea' });
    };
    const receipt = await verifyMapMarkers([claim], {
      fetchImpl: fetchImpl as typeof fetch,
      nominatimMinIntervalMs: 0,
    });
    expect(receipt.status).not.toBe('pass');
    expect(receipt.checks[0].reason).toBe('invalid-claim');
  });

  test('an ambiguous chain name with two equally-plausible search hits is cannot-determine, not an order-dependent guess', async () => {
    const claim = {
      placeId: 'chain-name',
      intendedName: 'Starbucks',
      longitude: 126.5,
      latitude: 33.24,
      crs: 'WGS-84' as const,
      countryCode: 'US',
      sourceUrl: 'https://example.test/chain-name',
      expectedReferentClass: 'land' as const,
    };
    const fetchImpl = async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/search')) {
        return response([
          { name: 'Starbucks Seoul', lon: '126.978', lat: '37.566' },
          { name: 'Starbucks New York', lon: '-73.9857', lat: '40.7484' },
        ]);
      }
      return response({ name: 'Somewhere', display_name: 'Somewhere, US' });
    };
    const receipt = await verifyMapMarkers([claim], {
      fetchImpl: fetchImpl as typeof fetch,
      nominatimMinIntervalMs: 0,
    });
    expect(receipt.status).toBe('cannot-determine');
    expect(receipt.checks[0].reason).toBe('provider-no-result');
  });

  test('an unambiguous exact name match still resolves even alongside a weaker substring match', async () => {
    const claim = {
      placeId: 'exact-wins',
      intendedName: 'Starbucks',
      longitude: 126.5,
      latitude: 33.24,
      crs: 'WGS-84' as const,
      countryCode: 'KR',
      sourceUrl: 'https://example.test/exact-wins',
      expectedReferentClass: 'land' as const,
    };
    const fetchImpl = async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/search')) {
        return response([
          { name: 'Starbucks Seoul Reserve', lon: '126.978', lat: '37.566' },
          { name: 'Starbucks', lon: '126.500537', lat: '33.24' },
        ]);
      }
      return response({ name: 'Starbucks', display_name: 'Starbucks, KR' });
    };
    const receipt = await verifyMapMarkers([claim], {
      fetchImpl: fetchImpl as typeof fetch,
      nominatimMinIntervalMs: 0,
    });
    expect(receipt.status).toBe('pass');
    expect(receipt.checks[0].distanceM).toBeLessThan(100);
  });

  test('a common chain name tied across many exact-tier hits still resolves via marker proximity', async () => {
    const claim = {
      placeId: 'chain-name-resolves',
      intendedName: 'Starbucks',
      longitude: -122.4194,
      latitude: 37.7749,
      crs: 'WGS-84' as const,
      countryCode: 'US',
      sourceUrl: 'https://example.test/chain-name-resolves',
      expectedReferentClass: 'land' as const,
    };
    const fetchImpl = async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/search')) {
        return response([
          { name: 'Starbucks', lon: '-73.9857', lat: '40.7484' },
          { name: 'Starbucks', lon: '2.3522', lat: '48.8566' },
          { name: 'Starbucks', lon: '-122.4194', lat: '37.7749' },
          { name: 'Starbucks', lon: '139.6917', lat: '35.6895' },
        ]);
      }
      return response({ name: 'Starbucks', display_name: 'Starbucks, San Francisco, US' });
    };
    const receipt = await verifyMapMarkers([claim], {
      fetchImpl: fetchImpl as typeof fetch,
      nominatimMinIntervalMs: 0,
    });
    expect(receipt.status).toBe('pass');
    expect(receipt.checks[0].distanceM).toBeLessThan(100);
  });

  test('two duplicate representations of the same place (node + way) resolve instead of colliding into cannot-determine', async () => {
    const claim = {
      placeId: 'duplicate-representation',
      intendedName: 'ICC Jeju',
      longitude: 126.4244958917,
      latitude: 33.2412740186,
      crs: 'WGS-84' as const,
      countryCode: 'KR',
      sourceUrl: 'https://example.test/duplicate-representation',
      expectedReferentClass: 'land' as const,
    };
    const fetchImpl = async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/search')) {
        return response([
          { name: 'ICC Jeju', lon: '126.4244958917', lat: '33.2412740186' },
          { name: 'ICC Jeju', lon: '126.4245', lat: '33.24128' },
        ]);
      }
      return response({ name: 'ICC Jeju', display_name: 'ICC Jeju, Seogwipo, Republic of Korea' });
    };
    const receipt = await verifyMapMarkers([claim], {
      fetchImpl: fetchImpl as typeof fetch,
      nominatimMinIntervalMs: 0,
    });
    expect(receipt.status).toBe('pass');
    expect(receipt.checks[0].distanceM).toBeLessThan(100);
  });
});
