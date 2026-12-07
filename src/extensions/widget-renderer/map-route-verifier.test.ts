import { describe, expect, test, vi } from 'vitest';
import { resolveOsmRouteGeometry, verifyMapRoutes, type Position } from './map-route-verifier.js';

const sourceId = 3793143;
const sourceUrl = `https://www.openstreetmap.org/relation/${sourceId}`;
const geometry: Position[] = Array.from({ length: 30 }, (_, index) => [
  126.416 + index * 0.0045,
  33.23 + Math.sin(index / 3) * 0.003,
]);

function overpassFetch(routeGeometry: Position[] = geometry) {
  return vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          elements: [
            {
              type: 'relation',
              id: sourceId,
              tags: { name: '제주올레 7코스', 'name:en': 'Jeju Olle Route 7', ref: '7' },
              members: [{ type: 'way', role: '', geometry: routeGeometry.map(([lon, lat]) => ({ lon, lat })) }],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  ) as unknown as typeof fetch;
}

describe('OSM route geometry verification', () => {
  test('resolves a relation with immutable source metadata and bounded simplification', async () => {
    const result = await resolveOsmRouteGeometry(sourceId, {
      fetchImpl: overpassFetch(),
      simplifyToleranceM: 0,
      now: () => new Date('2026-07-23T00:00:00Z'),
    });
    expect(result.sourceUrl).toBe(sourceUrl);
    expect(result.sourcePointCount).toBe(30);
    expect(result.renderedPointCount).toBe(30);
    expect(result.geometry).toEqual({ type: 'LineString', coordinates: geometry });
  });

  test('passes complete source geometry', async () => {
    const receipt = await verifyMapRoutes(
      [
        {
          routeId: 'olle-7',
          intendedName: 'Jeju Olle Route 7',
          aliases: ['제주올레 7코스'],
          geometry: { type: 'LineString', coordinates: geometry },
          crs: 'WGS-84',
          countryCode: 'KR',
          sourceKind: 'osm-relation',
          sourceId,
          sourceUrl,
        },
      ],
      { fetchImpl: overpassFetch(), now: () => new Date('2026-07-23T00:00:00Z') },
    );
    expect(receipt.status).toBe('pass');
    expect(receipt.checks[0]).toEqual(expect.objectContaining({ reason: 'verified', sourcePointCount: 30 }));
  });

  test('rejects a shortcut whose sourced endpoints hide an unsupported segment interior', async () => {
    const receipt = await verifyMapRoutes(
      [
        {
          routeId: 'olle-7',
          intendedName: 'Jeju Olle Route 7',
          geometry: { type: 'LineString', coordinates: [geometry[0], geometry[14], geometry[29]] },
          crs: 'WGS-84',
          countryCode: 'KR',
          sourceKind: 'osm-relation',
          sourceId,
          sourceUrl,
        },
      ],
      { fetchImpl: overpassFetch() },
    );
    expect(receipt.status).toBe('fail');
    expect(receipt.checks[0].reason).toBe('geometry-deviation-exceeded');
    expect(receipt.checks[0].authoredToSourceMaxM).toBeGreaterThan(250);
    expect(receipt.checks[0].warnings).toContain('geometry-sparse');
  });

  test('allows a reasonable simplification and exposes fidelity warnings', async () => {
    const gentleGeometry: Position[] = Array.from({ length: 30 }, (_, index) => [
      114.19 + index * 0.001,
      22.56 + Math.sin(index / 2) * 0.0002,
    ]);
    const authoredGeometry = [gentleGeometry[0], gentleGeometry[14], gentleGeometry[29]];
    const receipt = await verifyMapRoutes(
      [
        {
          routeId: 'wutong-main',
          intendedName: 'Jeju Olle Route 7',
          geometry: { type: 'LineString', coordinates: authoredGeometry },
          crs: 'WGS-84',
          countryCode: 'CN',
          sourceKind: 'osm-relation',
          sourceId,
          sourceUrl,
        },
      ],
      { fetchImpl: overpassFetch(gentleGeometry) },
    );
    expect(receipt.status).toBe('pass');
    expect(receipt.checks[0]).toEqual(
      expect.objectContaining({ reason: 'verified', warnings: expect.arrayContaining(['geometry-sparse']) }),
    );
    expect(receipt.checks[0].authoredToSourceMaxM).toBeLessThan(250);
  });

  test('does not convert provider failure into an authored guess', async () => {
    const receipt = await verifyMapRoutes(
      [
        {
          routeId: 'olle-7',
          intendedName: 'Jeju Olle Route 7',
          geometry: { type: 'LineString', coordinates: geometry },
          crs: 'WGS-84',
          countryCode: 'KR',
          sourceKind: 'osm-relation',
          sourceId,
          sourceUrl,
        },
      ],
      { fetchImpl: vi.fn(async () => new Response('down', { status: 503 })) as unknown as typeof fetch },
    );
    expect(receipt.status).toBe('cannot-determine');
    expect(receipt.checks[0].reason).toBe('source-unavailable');
  });
});
