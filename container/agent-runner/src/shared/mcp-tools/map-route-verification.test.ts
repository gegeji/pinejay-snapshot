import { afterEach, describe, expect, mock, test } from 'bun:test';
import {
  getOsmRouteGeometryToolDef,
  handleGetOsmRouteGeometry,
  handleVerifyMapRoutes,
  verifyMapRoutesToolDef,
} from './map-route-verification.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.NANOCLAW_HOST_WIDGET_URL;
  delete process.env.NANOCLAW_WIDGET_WRITE_BEARER;
});

describe('map route tools', () => {
  test('resolves OSM route geometry through the authenticated host', async () => {
    process.env.NANOCLAW_HOST_WIDGET_URL = 'http://host.test:3200';
    process.env.NANOCLAW_WIDGET_WRITE_BEARER = 'bearer';
    const fetchMock = mock(async () =>
      Response.json({
        sourceId: 3793143,
        geometry: {
          type: 'LineString',
          coordinates: [
            [1, 2],
            [3, 4],
          ],
        },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const result = await handleGetOsmRouteGeometry({ sourceId: 3793143 });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('3793143');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://host.test:3200/api/map-sources/osm-route',
      expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ Authorization: 'Bearer bearer' }) }),
    );
  });

  test('posts complete route claims and reports version-bound pass evidence', async () => {
    process.env.NANOCLAW_HOST_WIDGET_URL = 'http://host.test:3200';
    globalThis.fetch = mock(async () =>
      Response.json({ status: 'pass', htmlRevision: 2, stateVersion: 4, checks: [] }),
    ) as unknown as typeof fetch;
    const result = await handleVerifyMapRoutes({
      widgetId: 'widget_00000000000000000000000000000000',
      claims: [
        {
          routeId: 'olle-7',
          intendedName: 'Jeju Olle Route 7',
          geometry: {
            type: 'LineString',
            coordinates: [
              [126.4, 33.2],
              [126.5, 33.3],
            ],
          },
          crs: 'WGS-84',
          countryCode: 'KR',
          sourceKind: 'osm-relation',
          sourceId: 3793143,
          sourceUrl: 'https://www.openstreetmap.org/relation/3793143',
        },
      ],
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('state version 4');
  });

  test('reports the Host refusal message, and an unexpected verification reply instead of reading missing fields', async () => {
    process.env.NANOCLAW_HOST_WIDGET_URL = 'http://host.test:3200';
    const input = {
      widgetId: 'widget_00000000000000000000000000000000',
      claims: [
        {
          routeId: 'olle-7',
          intendedName: 'Jeju Olle Route 7',
          geometry: {
            type: 'LineString' as const,
            coordinates: [
              [126.4, 33.2],
              [126.5, 33.3],
            ],
          },
          crs: 'WGS-84' as const,
          countryCode: 'KR',
          sourceKind: 'osm-relation' as const,
          sourceId: 3793143,
          sourceUrl: 'https://www.openstreetmap.org/relation/3793143',
        },
      ],
    };
    globalThis.fetch = mock(async () =>
      Response.json({ error: { code: 'MAP_REVIEW_STALE', message: 'widget changed while checking' } }, { status: 409 }),
    ) as unknown as typeof fetch;
    const refused = await handleVerifyMapRoutes(input);
    expect(refused.content).toEqual([{ type: 'text', text: 'Error: widget changed while checking' }]);

    globalThis.fetch = mock(async () => Response.json({ status: 'pass', checks: [] })) as unknown as typeof fetch;
    const odd = await handleVerifyMapRoutes(input);
    expect(odd.isError).toBe(true);
    expect(JSON.stringify(odd.content)).toContain('host route verifier sent an unexpected reply: htmlRevision');
  });

  test('schemas require OSM identity and GeoJSON geometry', () => {
    expect(getOsmRouteGeometryToolDef.tool.name).toBe('get_osm_route_geometry');
    const claim = (verifyMapRoutesToolDef.tool.inputSchema as any).properties.claims.items;
    expect(claim.required).toEqual(
      expect.arrayContaining(['routeId', 'geometry', 'sourceKind', 'sourceId', 'sourceUrl']),
    );
    expect(claim.properties.geometry.oneOf).toHaveLength(2);
  });
});
