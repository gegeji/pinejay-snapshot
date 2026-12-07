import { afterEach, describe, expect, mock, test } from 'bun:test';
import { handleVerifyMapMarkers, verifyMapMarkersToolDef } from './map-marker-verification.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.NANOCLAW_HOST_WIDGET_URL;
  delete process.env.NANOCLAW_WIDGET_WRITE_BEARER;
});

describe('verify_map_markers tool', () => {
  test('posts claims to the host and returns the version-bound receipt', async () => {
    process.env.NANOCLAW_HOST_WIDGET_URL = 'http://host.test:3200';
    process.env.NANOCLAW_WIDGET_WRITE_BEARER = 'bearer';
    const fetchMock = mock(
      async () =>
        new Response(
          JSON.stringify({
            status: 'pass',
            checks: [{ placeId: 'icc-jeju', verdict: 'pass' }],
            htmlRevision: 2,
            stateVersion: 3,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await handleVerifyMapMarkers({
      widgetId: 'widget_00000000000000000000000000000000',
      claims: [
        {
          placeId: 'icc-jeju',
          intendedName: 'ICC Jeju',
          longitude: 126.4244958917,
          latitude: 33.2412740186,
          crs: 'WGS-84',
          countryCode: 'KR',
          sourceUrl: 'https://data.visitkorea.or.kr/linkedview/130877',
        },
      ],
    });

    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('state version 3');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://host.test:3200/api/widgets/widget_00000000000000000000000000000000/verify-map-markers',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer bearer' }),
      }),
    );
  });

  test('schema requires immutable claim identity, WGS-84 and source provenance', () => {
    const schema = verifyMapMarkersToolDef.tool.inputSchema as any;
    expect(schema.required).toEqual(['widgetId', 'claims']);
    const claim = schema.properties.claims.items;
    expect(claim.required).toEqual(
      expect.arrayContaining(['placeId', 'intendedName', 'longitude', 'latitude', 'crs', 'countryCode', 'sourceUrl']),
    );
    expect(claim.properties.crs.enum).toEqual(['WGS-84']);
  });
});
