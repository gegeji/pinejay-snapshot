import { describe, test, expect, beforeEach } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WidgetPngCache } from './png-cache.js';
import {
  createWidget,
  getStyleDraw,
  publishWidget,
  patchWidgetHtml,
  recordDesignCase,
  recordDesignCaseRulings,
  softDeleteWidget,
  getWidget,
  listRecentStyles,
  listWidgets,
  countWidgets,
  recordStyleDraw,
} from './db.js';
import { handleWidgetRequest, recordHostReview, type WidgetRouteContext } from './routes.js';
import { CATEGORY_STYLE_SETS, STYLE_CATEGORIES, styleSet, type StyleChoice } from './style-sets/catalog.js';
import { variantSample } from './style-sets/present.js';
import {
  ruledTestDraw,
  styledTestHtml,
  TEST_DESIGN_CASE,
  TEST_REVIEWER,
  TEST_RULINGS,
  withTestDirection,
} from './test-helpers.js';
import { migratedCentralDbImage } from '../../shared/db/__tests__/migrated-test-db.js';

const DESIGN_LAYER = {
  followsDirection: { answer: true, justification: 'The capture carries out the drawn set and its ruled case.' },
  resemblesRecent: { answer: false, justification: 'No recent widgets of this group were attached.' },
  advice: '',
};

let ctx: WidgetRouteContext;
let widgetsChanged: number;
beforeEach(() => {
  const db = new BetterSqlite3(migratedCentralDbImage());
  widgetsChanged = 0;
  ctx = {
    db,
    dashboardSecret: 'secret123',
    publicUrlBase: 'http://localhost:3200',
    logSendPrompt: () => {},
    rasterize: async (_url: string) => Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    routeWidgetPrompt: async () => true,
    getWidgetPromptStatus: async () => ({ status: 'idle', requestedAt: null }),
    onWidgetsChanged: () => {
      widgetsChanged += 1;
    },
  };
});

async function call(method: string, url: string, body?: unknown, auth?: string) {
  let contractedBody = body;
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const record = body as Record<string, unknown>;
    const isCreate = method === 'POST' && url === '/api/widgets';
    const isPatch = method === 'PATCH' && /^\/api\/widgets\/widget_[0-9a-f]{32}$/.test(url);
    const isFinalizeWithHtml =
      method === 'POST' &&
      /^\/api\/widgets\/widget_[0-9a-f]{32}\/finalize$/.test(url) &&
      typeof record.html === 'string';
    if (isCreate || isPatch || isFinalizeWithHtml) {
      const html = typeof record.html === 'string' ? record.html : '';
      const alreadyContracted = /^\s*<div\b[^>]*data-nanoclaw-contract=/i.test(html);
      contractedBody = {
        ...record,
        html: alreadyContracted
          ? html
          : `<div data-nanoclaw-contract="1" data-nanoclaw-kind="interactive" data-nanoclaw-style="interactive-control" style="display:contents">${html}</div>`,
      };
      if (isCreate) contractedBody = withTestDirection(ctx.db, contractedBody as Record<string, unknown>);
    }
  }
  return handleWidgetRequest(ctx, { method, url, body: contractedBody, authorization: auth });
}

async function rawCall(method: string, url: string, body?: unknown, auth?: string) {
  return handleWidgetRequest(ctx, { method, url, body, authorization: auth });
}

function submitHostReview(id: string, body: Record<string, unknown>) {
  return submitRawHostReview(id, {
    ...body,
    kindClassification: body.kindClassification ?? {
      observedKind: 'interactive',
      matchesDeclaredKind: true,
      justification: 'The rendered interaction matches the declared interactive artifact kind.',
    },
    styleCompliance: body.styleCompliance ?? {
      status: 'pass',
      almaLikeComposition: false,
      justification: 'The rendered composition does not use the frozen Alma card-grid grammar.',
    },
    copyTone: body.copyTone ?? {
      status: 'pass',
      justification: 'Labels state the finding; no disclaimer or preachy footer is visible.',
    },
    designLayer: body.designLayer ?? DESIGN_LAYER,
  });
}

const REVIEW_MODELS = {
  reviewer: { route: 'codex-oauth', model: 'gpt-6.1-sol' },
  author: { route: 'claude-oauth', model: 'claude-opus-5-5' },
};

async function submitRawHostReview(id: string, body: unknown) {
  return recordHostReview(ctx, id, body && typeof body === 'object' ? { ...REVIEW_MODELS, ...body } : body);
}

function chart(body: string): string {
  return `<div data-nanoclaw-contract="1" data-nanoclaw-kind="chart" data-nanoclaw-style="data-chart" style="display:contents">${body}</div>`;
}

function createUnstyled(html: string, initialState?: unknown): string {
  return createWidget(ctx.db, {
    agentGroupId: 'g',
    html: `<div data-nanoclaw-contract="1" data-nanoclaw-kind="interactive" data-nanoclaw-style="interactive-control" style="display:contents">${html}</div>`,
    artifactKind: 'interactive',
    initialState,
  }).id;
}

function operationalMapboxHtml(content: string): string {
  return (
    `<div id="map" data-nanoclaw-mapbox>${content}</div>` +
    '<script src="https://api.mapbox.com/mapbox-gl-js/v3.26.0/mapbox-gl.js"></script>' +
    '<script>new mapboxgl.Map({container:"map"})</script>'
  );
}

function editorialSpecimenHtml(content = 'Policy detail'): string {
  return (
    '<div data-nanoclaw-contract="1" data-nanoclaw-kind="infographic" ' +
    'data-nanoclaw-style="editorial-specimen" style="display:contents">' +
    `<section data-nanoclaw-role="dominant-visual">${content}</section>` +
    '<aside data-nanoclaw-role="annotation">Margin note</aside>' +
    '<aside data-nanoclaw-role="annotation">Source note</aside>' +
    '<span data-nanoclaw-role="inspection-lens" style="border-radius:50%">Detail A</span>' +
    '<span data-nanoclaw-role="inspection-lens" style="border-radius:50%">Detail B</span>' +
    '</div>'
  );
}

describe('POST /api/widgets', () => {
  test('creates a widget', async () => {
    const r = await call('POST', '/api/widgets', { agentGroupId: 'g', title: 'Hi', html: '<h1/>' });
    expect(r.status).toBe(201);
    expect((r.body as any).id).toMatch(/^widget_/);
    expect((r.body as any).url).toBe(`http://localhost:3200/widget/${(r.body as any).id}`);
    expect((r.body as any).status).toBe('draft');
  });
  test('returns the public viewer link while the rasterizer keeps the loopback base', async () => {
    const rasterized: string[] = [];
    ctx.viewerUrlBase = 'https://nano.example.dev';
    ctx.rasterize = async (url: string) => {
      rasterized.push(url);
      return Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    };
    const r = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<h1/>' });
    const id = (r.body as any).id;
    expect((r.body as any).url).toBe(`https://nano.example.dev/widget/${id}`);
    const published = await call('POST', `/api/widgets/${id}/finalize`, {});
    await call('GET', `/api/widgets/${id}.png`);
    const publicationId = (published.body as any).publication.id;
    expect(rasterized).toEqual([`http://localhost:3200/widget/${id}?mode=rasterize&publication=${publicationId}`]);
  });
  test('creates a stateful widget with durable initial state', async () => {
    const initialState = { camera: { center: [126.5, 33.35], zoom: 9 } };
    const r = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<div/>', initialState });
    const id = (r.body as any).id;
    expect((await call('GET', `/api/widgets/${id}/state`)).body).toEqual({ state: initialState, version: 1 });
  });
  test('400 when agentGroupId missing', async () => {
    const r = await call('POST', '/api/widgets', { html: 'x' });
    expect(r.status).toBe(400);
  });
  test('400 when generated HTML hardcodes a color', async () => {
    const r = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html: chart('<div style="background:#f5f6f3">x</div>'),
    });
    expect(r.status).toBe(400);
    expect((r.body as any).error).toEqual(
      expect.objectContaining({
        code: 'THEME_TOKEN_REQUIRED',
        message: expect.stringMatching(/literal colors outside the palette/),
      }),
    );
  });
  test('stores a light-only palette with the dark values the Host checked', async () => {
    const palette =
      '<style>:root{--w-paper:#faf8f5;--w-ink:#1a1510;--w-ink-muted:#5a4f42;--w-rule:#8a7a68;--w-accent:#b0412e}</style>';
    const r = await call('POST', '/api/widgets', { agentGroupId: 'g', html: chart(`${palette}<p>x</p>`) });
    expect(r.status).toBe(201);
    const stored = getWidget(ctx.db, (r.body as any).id)!.html;
    expect(stored).toMatch(/--w-paper: light-dark\(#faf8f5, #[0-9a-f]{6}\)/);
    expect(stored).toMatch(/--w-accent: light-dark\(#b0412e, #[0-9a-f]{6}\)/);
  });
  test('400 when Agent HTML is missing the visual contract', async () => {
    const r = await rawCall('POST', '/api/widgets', { agentGroupId: 'g', html: '<h1>Unmarked</h1>' });
    expect(r.status).toBe(400);
    expect((r.body as any).error.code).toBe('VISUAL_CONTRACT_INVALID');
  });
  test('400 when Agent HTML explicitly selects frozen Alma', async () => {
    const r = await rawCall('POST', '/api/widgets', {
      agentGroupId: 'g',
      html: '<div data-nanoclaw-contract="1" data-nanoclaw-kind="infographic" data-nanoclaw-style="alma-container"></div>',
    });
    expect(r.status).toBe(400);
    expect((r.body as any).error.message).toMatch(/frozen historical reference/);
  });
  test('400 when role markers are pasted onto a repeated rounded-card grid', async () => {
    const cards = Array.from(
      { length: 4 },
      (_, index) => `<div class="card" style="border-radius:12px">Card ${index + 1}</div>`,
    ).join('');
    const r = await rawCall('POST', '/api/widgets', {
      agentGroupId: 'g',
      html: editorialSpecimenHtml(cards),
    });
    expect(r.status).toBe(400);
    expect((r.body as any).error.code).toBe('VISUAL_CONTRACT_INVALID');
    expect((r.body as any).error.message).toMatch(/repeated card grid/);
  });
});

describe('PATCH /api/widgets/:id', () => {
  test('updates html', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g' });
    const id = (c.body as any).id;
    const r = await call('PATCH', `/api/widgets/${id}`, { html: '<p>2</p>' });
    expect(r.status).toBe(200);
    expect((r.body as any).status).toBe('draft');
  });
  test('409 after finalize', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g' });
    const id = (c.body as any).id;
    await call('POST', `/api/widgets/${id}/finalize`, {});
    const r = await call('PATCH', `/api/widgets/${id}`, { html: 'x' });
    expect(r.status).toBe(409);
  });
  test('400 when a streaming update hardcodes a color', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g' });
    const r = await call('PATCH', `/api/widgets/${(c.body as any).id}`, { html: '<p style="color:rgb(1,2,3)">x</p>' });
    expect(r.status).toBe(400);
    expect((r.body as any).error.code).toBe('THEME_TOKEN_REQUIRED');
  });
  test('400 when a streaming update changes the declared artifact kind', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>Interactive</p>' });
    const r = await rawCall('PATCH', `/api/widgets/${(c.body as any).id}`, {
      html: editorialSpecimenHtml(),
    });
    expect(r.status).toBe(400);
    expect((r.body as any).error.message).toMatch(/cannot change from interactive to infographic/);
  });
  test('stores the declared kind at creation and checks later edits against the column', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>Interactive</p>' });
    const id = (c.body as any).id;
    const row = ctx.db.prepare('SELECT artifact_kind, html_updated_at FROM widgets WHERE id=?').get(id) as {
      artifact_kind: string;
      html_updated_at: number;
    };
    expect(row.artifact_kind).toBe('interactive');
    expect(row.html_updated_at).toBeGreaterThan(0);
    ctx.db.prepare(`UPDATE widgets SET html='<p>bare</p>' WHERE id=?`).run(id);
    const r = await rawCall('PATCH', `/api/widgets/${id}`, { html: editorialSpecimenHtml() });
    expect(r.status).toBe(400);
    expect((r.body as any).error.message).toMatch(/cannot change from interactive to infographic/);
  });
});

describe('POST /api/widgets/:id/finalize', () => {
  const iccJejuPlace = {
    id: 'icc-jeju',
    name: 'ICC Jeju',
    coordinates: [126.4244958917, 33.2412740186],
    crs: 'WGS-84',
    countryCode: 'KR',
    sourceUrl: 'https://data.visitkorea.or.kr/linkedview/130877',
  };

  test('publishes and returns the publication record', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g' });
    const id = (c.body as any).id;
    const r = await call('POST', `/api/widgets/${id}/finalize`, { html: '<p>end</p>' });
    expect(r.status).toBe(200);
    expect((r.body as any).status).toBe('published');
    expect((r.body as any).didFinalize).toBe(true);
    const publication = (r.body as any).publication;
    expect(publication.id).toMatch(/^pub_[0-9a-f]{32}$/);
    expect(publication).toMatchObject({ htmlRevision: 2, stateVersion: 0, backfilled: false });
    expect(publication.attachmentMessageId).toBe(`msg-${publication.id}`);
    expect(widgetsChanged).toBe(2);
  });
  test('a repeated publish returns the same publication, also after a state change', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', initialState: { view: 'a' } });
    const id = (c.body as any).id;
    const first = await call('POST', `/api/widgets/${id}/finalize`, {});
    await call('PUT', `/api/widgets/${id}/state`, { state: { view: 'b' } });
    const r = await call('POST', `/api/widgets/${id}/finalize`, {});
    expect(r.status).toBe(200);
    expect((r.body as any).didFinalize).toBe(false);
    expect((r.body as any).publication).toEqual((first.body as any).publication);
    expect((r.body as any).publication.stateVersion).toBe(1);
    expect(widgetsChanged).toBe(2);
  });
  test('only the publishing session may write the attachment of an existing publication', async () => {
    const sessions: Record<string, string> = { 'Bearer bearer-a': 'sess-a', 'Bearer bearer-b': 'sess-b' };
    ctx.writeAuth = (authorization) => !!authorization && authorization in sessions;
    ctx.callerSession = (authorization) => (authorization ? (sessions[authorization] ?? null) : null);
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', sessionId: 'sess-old' }, 'Bearer bearer-a');
    const id = (c.body as any).id;
    const first = await call('POST', `/api/widgets/${id}/finalize`, {}, 'Bearer bearer-a');
    expect((first.body as any).didFinalize).toBe(true);
    expect((first.body as any).attachmentOwner).toBe(true);
    const publicationId = (first.body as any).publication.id;
    const row = ctx.db.prepare('SELECT session_id FROM widget_publications WHERE id=?').get(publicationId) as {
      session_id: string;
    };
    expect(row.session_id).toBe('sess-a');

    const retry = await call('POST', `/api/widgets/${id}/finalize`, {}, 'Bearer bearer-a');
    expect((retry.body as any).didFinalize).toBe(false);
    expect((retry.body as any).attachmentOwner).toBe(true);
    const other = await call('POST', `/api/widgets/${id}/finalize`, {}, 'Bearer bearer-b');
    expect(other.status).toBe(200);
    expect((other.body as any).didFinalize).toBe(false);
    expect((other.body as any).attachmentOwner).toBe(false);
    expect((other.body as any).publication).toEqual((first.body as any).publication);
  });
  test('400 when final HTML hardcodes an SVG fill', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', html: chart('<p>x</p>') });
    const r = await call('POST', `/api/widgets/${(c.body as any).id}/finalize`, {
      html: chart('<svg><rect fill="#fff" /></svg>'),
    });
    expect(r.status).toBe(400);
    expect((r.body as any).error.code).toBe('THEME_TOKEN_REQUIRED');
  });

  test('rejects finalization if an invalid draft bypassed the HTTP write boundary', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>Initially valid</p>' });
    const id = (c.body as any).id;
    patchWidgetHtml(ctx.db, id, '<div>Unmarked database payload</div>');

    const r = await call('POST', `/api/widgets/${id}/finalize`, {});
    expect(r.status).toBe(409);
    expect((r.body as any).error.code).toBe('VISUAL_CONTRACT_INVALID');
  });

  test('rejects finalization when final HTML changes the artifact kind', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>Interactive</p>' });
    const id = (c.body as any).id;
    const chart =
      '<div data-nanoclaw-contract="1" data-nanoclaw-kind="chart" data-nanoclaw-style="data-chart">chart</div>';
    const r = await rawCall('POST', `/api/widgets/${id}/finalize`, { html: chart });
    expect(r.status).toBe(409);
    expect((r.body as any).error.message).toMatch(/cannot change from interactive to chart/);
  });

  test('revalidates stored theme tokens if a draft bypassed the HTTP write boundary', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', html: chart('<p>Initially valid</p>') });
    const id = (c.body as any).id;
    patchWidgetHtml(ctx.db, id, chart('<p style="color:#fff">bad</p>'));
    const r = await call('POST', `/api/widgets/${id}/finalize`, {});
    expect(r.status).toBe(400);
    expect((r.body as any).error.code).toBe('THEME_TOKEN_REQUIRED');
  });

  test('Mapbox finalization requires a passing receipt for the current HTML/state', async () => {
    const html = '<div data-nanoclaw-mapbox>map</div>';
    const c = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html,
      initialState: { places: [iccJejuPlace] },
    });
    const id = (c.body as any).id;
    const missing = await call('POST', `/api/widgets/${id}/finalize`, { html });
    expect(missing.status).toBe(409);
    expect((missing.body as any).error.code).toBe('MAP_REVIEW_REQUIRED');

    ctx.verifyMapMarkers = async () => ({
      schema: 'nanoclaw.widget-marker-verification.v1',
      status: 'pass',
      checkedAt: '2026-07-20T00:00:00.000Z',
      checks: [],
    });
    const verified = await call('POST', `/api/widgets/${id}/verify-map-markers`, {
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
    expect(verified.status).toBe(200);
    expect((verified.body as any).htmlRevision).toBe(1);
    expect((verified.body as any).stateVersion).toBe(1);
    expect((await call('POST', `/api/widgets/${id}/finalize`, { html })).status).toBe(200);
  });

  test('state changes make prior marker evidence stale', async () => {
    const html = '<div data-nanoclaw-mapbox>map</div>';
    const placeA = {
      id: 'a',
      name: 'A',
      coordinates: [1, 1],
      crs: 'WGS-84',
      countryCode: 'SG',
      sourceUrl: 'https://example.test/a',
    };
    const c = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html,
      initialState: { places: [placeA] },
    });
    const id = (c.body as any).id;
    ctx.verifyMapMarkers = async () => ({
      schema: 'nanoclaw.widget-marker-verification.v1',
      status: 'pass',
      checkedAt: '2026-07-20T00:00:00.000Z',
      checks: [],
    });
    await call('POST', `/api/widgets/${id}/verify-map-markers`, {
      claims: [
        {
          placeId: 'a',
          intendedName: 'A',
          longitude: 1,
          latitude: 1,
          crs: 'WGS-84',
          countryCode: 'SG',
          sourceUrl: 'https://example.test/a',
        },
      ],
    });
    await call('PUT', `/api/widgets/${id}/state`, {
      state: { places: [{ ...placeA, name: 'B' }] },
      version: 1,
    });
    const stale = await call('POST', `/api/widgets/${id}/finalize`, { html });
    expect(stale.status).toBe(409);
    expect((stale.body as any).error.code).toBe('MAP_REVIEW_REQUIRED');
  });

  test('marker verification rejects claims that omit a semantic place', async () => {
    const html = '<div data-nanoclaw-mapbox>map</div>';
    ctx.verifyMapMarkers = async () => {
      throw new Error('coverage validation must run before the provider');
    };
    const c = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html,
      initialState: {
        places: [
          iccJejuPlace,
          {
            id: 'airport',
            name: 'Jeju International Airport',
            coordinates: [126.493, 33.5104],
            crs: 'WGS-84',
            countryCode: 'KR',
            sourceUrl: 'https://example.test/airport',
          },
        ],
      },
    });
    const id = (c.body as any).id;
    const result = await call('POST', `/api/widgets/${id}/verify-map-markers`, {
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
    expect(result.status).toBe(409);
    expect((result.body as any).error.code).toBe('MAP_CLAIM_COVERAGE_INVALID');
  });

  test('route finalization requires source-backed geometry receipt', async () => {
    const geometry = {
      type: 'LineString' as const,
      coordinates: [
        [126.41, 33.23],
        [126.42, 33.24],
        [126.43, 33.245],
        [126.44, 33.24],
        [126.45, 33.235],
        [126.46, 33.23],
      ],
    };
    const route = {
      id: 'olle-7',
      name: 'Jeju Olle Route 7',
      aliases: ['제주올레 7코스'],
      geometry,
      crs: 'WGS-84',
      countryCode: 'KR',
      sourceKind: 'osm-relation',
      sourceId: 3793143,
      sourceUrl: 'https://www.openstreetmap.org/relation/3793143',
    };
    const html = operationalMapboxHtml('route map');
    const created = await call('POST', '/api/widgets', { agentGroupId: 'g', html, initialState: { routes: [route] } });
    const id = (created.body as any).id;
    expect((await call('POST', `/api/widgets/${id}/finalize`, {})).body).toEqual(
      expect.objectContaining({ error: expect.objectContaining({ code: 'MAP_ROUTE_REVIEW_REQUIRED' }) }),
    );
    ctx.verifyMapRoutes = async () => ({
      schema: 'nanoclaw.widget-route-verification.v1',
      status: 'pass',
      checkedAt: '2026-07-23T00:00:00.000Z',
      checks: [],
    });
    const verified = await call('POST', `/api/widgets/${id}/verify-map-routes`, {
      claims: [
        {
          routeId: route.id,
          intendedName: route.name,
          aliases: route.aliases,
          geometry,
          crs: route.crs,
          countryCode: route.countryCode,
          sourceKind: route.sourceKind,
          sourceId: route.sourceId,
          sourceUrl: route.sourceUrl,
        },
      ],
    });
    expect(verified.status).toBe(200);
    expect((await call('POST', `/api/widgets/${id}/finalize`, {})).status).toBe(200);
  });

  test('vector route state cannot masquerade as Mapbox with only a marker attribute', async () => {
    const created = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html: '<div data-nanoclaw-mapbox data-nanoclaw-route-map>无底图概略图</div>',
      initialState: {
        routes: [
          {
            id: 'bitong',
            name: '碧桐道',
            geometry: {
              type: 'LineString',
              coordinates: [
                [114.2, 22.56],
                [114.21, 22.57],
              ],
            },
          },
        ],
      },
    });
    const result = await call('POST', `/api/widgets/${(created.body as any).id}/finalize`, {});
    expect(result.status).toBe(409);
    expect((result.body as any).error.code).toBe('MAPBOX_RUNTIME_REQUIRED');
  });

  test('literal line geometry cannot bypass canonical state.routes', async () => {
    const html = `<div data-nanoclaw-mapbox><script>const source={type:'LineString',coordinates:[[126,33],[127,34]]}</script></div>`;
    const created = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html,
      initialState: { camera: { zoom: 8 } },
    });
    const result = await call('POST', `/api/widgets/${(created.body as any).id}/finalize`, {});
    expect(result.status).toBe(409);
    expect((result.body as any).error.code).toBe('MAP_ROUTE_STATE_REQUIRED');
  });

  test('standalone raster route maps cannot publish as geographic camera surfaces', async () => {
    expect(ctx.requireVisualReview).toBeFalsy();
    const html = '<div data-nanoclaw-route-map><img src="https://official.test/route.jpg"></div>';
    const created = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html,
      initialState: { view: 'overview', overviewZoom: 6, detailZoom: 13 },
    });
    const id = (created.body as any).id;
    const result = await call('POST', `/api/widgets/${id}/finalize`, {});
    expect(result.status).toBe(409);
    expect((result.body as any).error.code).toBe('MAPBOX_RUNTIME_REQUIRED');
  });
});

describe('screenshot-backed visual review gate', () => {
  const passDimension = {
    status: 'pass',
    justification: 'Rendered screenshot shows a clear, accurate, and legible result.',
  };

  beforeEach(() => {
    ctx.requireVisualReview = true;
  });

  test('rejects screenshot capture and review submission for an invalid stored draft', async () => {
    const created = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>Initially valid</p>' });
    const id = (created.body as any).id;
    patchWidgetHtml(ctx.db, id, '<div>Unmarked database payload</div>');

    const screenshot = await call('POST', `/api/widgets/${id}/review-screenshot`, {});
    expect(screenshot.status).toBe(409);
    expect((screenshot.body as any).error.code).toBe('VISUAL_CONTRACT_INVALID');

    const review = await submitHostReview(id, {
      screenshotId: 'screenshot_untrusted',
      design: passDimension,
      informationAccuracy: passDimension,
      aesthetics: passDimension,
    });
    expect(review.status).toBe(409);
    expect((review.body as any).error.code).toBe('VISUAL_CONTRACT_INVALID');
  });

  test('rejects screenshot capture when stored HTML bypasses theme tokens', async () => {
    const id = createUnstyled('<p>Initially valid</p>');
    patchWidgetHtml(
      ctx.db,
      id,
      '<div data-nanoclaw-contract="1" data-nanoclaw-kind="interactive" data-nanoclaw-style="interactive-control"><p style="color:#fff">bad</p></div>',
    );
    const screenshot = await call('POST', `/api/widgets/${id}/review-screenshot`, {});
    expect(screenshot.status).toBe(409);
    expect((screenshot.body as any).error.code).toBe('THEME_TOKEN_REQUIRED');
  });

  test('rejects a generic three-dimension pass without explicit kind and style verdicts', async () => {
    const created = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>Valid draft</p>' });
    const id = (created.body as any).id;
    const shot = await call('POST', `/api/widgets/${id}/review-screenshot`, {});
    const review = await submitRawHostReview(id, {
      screenshotId: shot.headers?.['x-nanoclaw-screenshot-id'],
      design: passDimension,
      informationAccuracy: passDimension,
      aesthetics: passDimension,
    });
    expect(review.status).toBe(400);
    expect((review.body as any).error.code).toBe('INVALID_VISUAL_REVIEW');
  });

  test('forces overall revision when explicit style evidence identifies Alma composition', async () => {
    const created = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>Valid draft</p>' });
    const id = (created.body as any).id;
    const shot = await call('POST', `/api/widgets/${id}/review-screenshot`, {});
    const review = await submitHostReview(id, {
      screenshotId: shot.headers?.['x-nanoclaw-screenshot-id'],
      design: passDimension,
      informationAccuracy: passDimension,
      aesthetics: passDimension,
      styleCompliance: {
        status: 'revise',
        almaLikeComposition: true,
        justification: 'The screenshot visibly repeats concept cards and connector bands from Alma.',
      },
      revisionInstructions: 'Replace the repeated cards with one subject-native dominant composition.',
    });
    expect(review.status).toBe(200);
    expect((review.body as any).status).toBe('revise');
  });

  test('blocks finalize until all three screenshot dimensions pass', async () => {
    const created = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<h1>Draft</h1>' });
    const id = (created.body as any).id;
    const missing = await call('POST', `/api/widgets/${id}/finalize`, {});
    expect(missing.status).toBe(409);
    expect((missing.body as any).error.code).toBe('VISUAL_REVIEW_REQUIRED');

    const shot = await call('POST', `/api/widgets/${id}/review-screenshot`, {});
    expect(shot.status).toBe(200);
    expect(shot.contentType).toBe('image/png');
    const screenshotId = shot.headers?.['x-nanoclaw-screenshot-id'];
    expect(screenshotId).toMatch(/^screenshot_/);

    const revise = await submitHostReview(id, {
      screenshotId,
      design: { status: 'revise', justification: 'The title hierarchy is visually too weak to scan.' },
      informationAccuracy: passDimension,
      aesthetics: passDimension,
      revisionInstructions: 'Increase title hierarchy and capture a new screenshot.',
    });
    expect((revise.body as any).status).toBe('revise');
    const blocked = await call('POST', `/api/widgets/${id}/finalize`, {});
    expect((blocked.body as any).error.code).toBe('VISUAL_REVIEW_INCOMPLETE');

    await call('PATCH', `/api/widgets/${id}`, { html: '<h1 style="font-weight:600">Draft</h1>' });
    const stale = await submitHostReview(id, {
      screenshotId,
      design: passDimension,
      informationAccuracy: passDimension,
      aesthetics: passDimension,
    });
    expect(stale.status).toBe(409);
    expect((stale.body as any).error.code).toBe('VISUAL_REVIEW_STALE');

    const freshShot = await call('POST', `/api/widgets/${id}/review-screenshot`, {});
    const freshId = freshShot.headers?.['x-nanoclaw-screenshot-id'];
    const passed = await submitHostReview(id, {
      screenshotId: freshId,
      design: passDimension,
      informationAccuracy: passDimension,
      aesthetics: passDimension,
    });
    expect((passed.body as any).status).toBe('pass');
    expect((await call('POST', `/api/widgets/${id}/finalize`, {})).status).toBe(200);
  });

  test('captures a diagnostic screenshot after a finalized widget is re-driven', async () => {
    const created = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html: '<p>Published interactive map view</p>',
      initialState: { camera: { zoom: 10 } },
    });
    const id = (created.body as any).id;
    publishWidget(ctx.db, id);
    await call('PUT', `/api/widgets/${id}/state`, {
      state: { camera: { zoom: 8 } },
      version: 1,
    });

    const shot = await call('POST', `/api/widgets/${id}/review-screenshot`, {});
    expect(shot.status).toBe(200);
    expect(shot.headers?.['x-nanoclaw-state-version']).toBe('2');
    expect(shot.headers?.['x-nanoclaw-widget-lifecycle']).toBe('published');

    const review = await submitHostReview(id, {
      screenshotId: shot.headers?.['x-nanoclaw-screenshot-id'],
      design: passDimension,
      informationAccuracy: passDimension,
      aesthetics: passDimension,
    });
    expect(review.status).toBe(409);
    expect((review.body as any).error.code).toBe('FINALIZED');
  });

  test('rejects last-minute HTML changes after review', async () => {
    const created = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>Reviewed</p>' });
    const id = (created.body as any).id;
    const shot = await call('POST', `/api/widgets/${id}/review-screenshot`, {});
    await submitHostReview(id, {
      screenshotId: shot.headers?.['x-nanoclaw-screenshot-id'],
      design: passDimension,
      informationAccuracy: passDimension,
      aesthetics: passDimension,
    });
    const result = await call('POST', `/api/widgets/${id}/finalize`, { html: '<p>Changed</p>' });
    expect(result.status).toBe(409);
    expect((result.body as any).error.code).toBe('VISUAL_REVIEW_STALE');
  });

  test('shows current pass justifications on the finalized page and hides stale evidence', async () => {
    const id = createUnstyled('<p>Reviewed</p>', { value: 5 });
    const shot = await call('POST', `/api/widgets/${id}/review-screenshot`, {});
    await submitHostReview(id, {
      screenshotId: shot.headers?.['x-nanoclaw-screenshot-id'],
      design: { status: 'pass', justification: '标题与正文形成了清晰且稳定的视觉层级。' },
      informationAccuracy: { status: 'pass', justification: '页面显示数值 5，与提供的数据完全一致。' },
      aesthetics: { status: 'pass', justification: '颜色、间距和文本对比度均保持清晰可读。' },
    });

    const draftPage = await call('GET', `/widget/${id}`);
    expect(String(draftPage.body)).not.toContain('class="widget-record"');

    await call('POST', `/api/widgets/${id}/finalize`, {});
    const finalizedPage = await call('GET', `/widget/${id}`);
    expect(String(finalizedPage.body)).toContain('data-record="current"');
    expect(String(finalizedPage.body)).toContain('标题与正文形成了清晰且稳定的视觉层级。');
    expect(String(finalizedPage.body)).toContain('页面显示数值 5，与提供的数据完全一致。');
    expect(String(finalizedPage.body)).toContain('颜色、间距和文本对比度均保持清晰可读。');
    expect(String(finalizedPage.body)).toContain('六项全部通过');
    expect(String(finalizedPage.body)).toContain(
      'Labels state the finding; no disclaimer or preachy footer is visible.',
    );
    expect(String(finalizedPage.body)).toContain('id="widget-review-design-layer"');

    await call('PUT', `/api/widgets/${id}/state`, { state: { value: 6 }, version: 1 });
    const stalePage = await call('GET', `/widget/${id}`);
    expect(String(stalePage.body)).not.toContain('六项全部通过');
    expect(String(stalePage.body)).toContain('data-record="trail"');
  });

  test('route maps require same-content overview and sufficiently zoomed detail captures', async () => {
    let rasterNumber = 0;
    ctx.rasterize = async () => Buffer.from(`route-map-${rasterNumber++}`);
    const geometry = {
      type: 'LineString' as const,
      coordinates: [
        [126.41, 33.23],
        [126.42, 33.24],
        [126.43, 33.245],
        [126.44, 33.24],
        [126.45, 33.235],
        [126.46, 33.23],
      ],
    };
    const route = {
      id: 'olle-7',
      name: 'Jeju Olle Route 7',
      geometry,
      crs: 'WGS-84',
      countryCode: 'KR',
      sourceKind: 'osm-relation',
      sourceId: 3793143,
      sourceUrl: 'https://www.openstreetmap.org/relation/3793143',
    };
    const html = operationalMapboxHtml('route map');
    const created = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html,
      initialState: { routes: [route], camera: { center: [126.5, 33.35], zoom: 7 } },
    });
    const id = (created.body as any).id;
    ctx.verifyMapRoutes = async () => ({
      schema: 'nanoclaw.widget-route-verification.v1',
      status: 'pass',
      checkedAt: '2026-07-23T00:00:00Z',
      checks: [],
    });

    expect((await call('POST', `/api/widgets/${id}/review-screenshot`, { reviewKind: 'map-overview' })).status).toBe(
      200,
    );
    await call('PUT', `/api/widgets/${id}/state`, {
      state: { routes: [route], camera: { center: [126.5, 33.35], zoom: 10 } },
      version: 1,
    });
    await call('POST', `/api/widgets/${id}/verify-map-routes`, {
      claims: [
        {
          routeId: route.id,
          intendedName: route.name,
          geometry,
          crs: route.crs,
          countryCode: route.countryCode,
          sourceKind: route.sourceKind,
          sourceId: route.sourceId,
          sourceUrl: route.sourceUrl,
        },
      ],
    });
    const standard = await call('POST', `/api/widgets/${id}/review-screenshot`, {});
    await submitHostReview(id, {
      screenshotId: standard.headers?.['x-nanoclaw-screenshot-id'],
      design: passDimension,
      informationAccuracy: passDimension,
      aesthetics: passDimension,
    });
    const missingDetail = await call('POST', `/api/widgets/${id}/finalize`, {});
    expect((missingDetail.body as any).error.code).toBe('MAP_MULTI_VIEW_REVIEW_REQUIRED');

    expect((await call('POST', `/api/widgets/${id}/review-screenshot`, { reviewKind: 'map-detail' })).status).toBe(200);
    expect((await call('POST', `/api/widgets/${id}/finalize`, {})).status).toBe(200);
  });

  test('CSS-resized official raster maps cannot impersonate route-map zoom', async () => {
    const html = '<div data-nanoclaw-route-map><img src="https://official.test/route.jpg"></div>';
    const created = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html,
      initialState: { view: 'overview', camera: { center: [126.533, 33.242], zoom: 10 } },
    });
    const id = (created.body as any).id;
    await call('POST', `/api/widgets/${id}/review-screenshot`, { reviewKind: 'map-overview' });
    await call('PUT', `/api/widgets/${id}/state`, {
      state: { view: 'detail', camera: { center: [126.533, 33.242], zoom: 12 } },
      version: 1,
    });
    ctx.rasterize = async () => Buffer.from('same-map-image-at-a-different-css-width');
    const standard = await call('POST', `/api/widgets/${id}/review-screenshot`, {});
    await submitHostReview(id, {
      screenshotId: standard.headers?.['x-nanoclaw-screenshot-id'],
      design: passDimension,
      informationAccuracy: passDimension,
      aesthetics: passDimension,
    });
    await call('POST', `/api/widgets/${id}/review-screenshot`, { reviewKind: 'map-detail' });
    const result = await call('POST', `/api/widgets/${id}/finalize`, {});
    expect(result.status).toBe(409);
    expect((result.body as any).error.code).toBe('MAPBOX_RUNTIME_REQUIRED');
  });

  test('a non-Mapbox route map cannot finalize literal route geometry without canonical state.routes and verify_map_routes evidence', async () => {
    const html =
      '<div data-nanoclaw-route-map><svg><polyline points="0,0 10,10"></polyline></svg>' +
      "<script>var path={type:'LineString',coordinates:[[126.4,33.2],[126.9,33.4]]};</script></div>";
    const created = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html,
      initialState: { view: 'overview', overviewZoom: 6, detailZoom: 13 },
    });
    const id = (created.body as any).id;
    await call('POST', `/api/widgets/${id}/review-screenshot`, { reviewKind: 'map-overview' });
    await call('PUT', `/api/widgets/${id}/state`, {
      state: { view: 'detail', overviewZoom: 6, detailZoom: 13 },
      version: 1,
    });
    ctx.rasterize = async () => Buffer.from('detail-view-bytes');
    const standard = await call('POST', `/api/widgets/${id}/review-screenshot`, {});
    await submitHostReview(id, {
      screenshotId: standard.headers?.['x-nanoclaw-screenshot-id'],
      design: passDimension,
      informationAccuracy: passDimension,
      aesthetics: passDimension,
    });
    await call('POST', `/api/widgets/${id}/review-screenshot`, { reviewKind: 'map-detail' });
    const result = await call('POST', `/api/widgets/${id}/finalize`, {});
    expect(result.status).toBe(409);
    expect((result.body as any).error.code).toBe('MAP_ROUTE_STATE_REQUIRED');
  });
});

describe('GET /api/widgets/:id/html', () => {
  test('returns html + isStreaming + theme', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<h1>x</h1>' });
    const id = (c.body as any).id;
    const r = await call('GET', `/api/widgets/${id}/html`);
    expect(r.status).toBe(200);
    expect((r.body as any).html).toContain('data-nanoclaw-contract="1"');
    expect((r.body as any).html).toContain('<h1>x</h1>');
    expect((r.body as any).isStreaming).toBe(true);
    expect((r.body as any).theme).toBe('light');
    expect((r.body as any).visualContract).toBeUndefined();
  });
  test('returns visualContract only when explicitly requested', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<h1>x</h1>' });
    const id = (c.body as any).id;
    const r = await call('GET', `/api/widgets/${id}/html?include=visualContract`);
    expect(r.status).toBe(200);
    expect((r.body as any).visualContract).toEqual(
      expect.objectContaining({ kind: 'interactive', style: 'interactive-control' }),
    );
  });
  test('anonymous contract opt-in cannot enumerate the group through review context', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<h1>x</h1>' });
    const id = (c.body as any).id;
    ctx.writeAuth = (authorization) => authorization === 'Bearer reviewer';
    const anonymous = await call('GET', `/api/widgets/${id}/html?include=visualContract`);
    expect((anonymous.body as any).visualContract).toBeDefined();
    expect((anonymous.body as any).recentPublishedIds).toBeUndefined();
    expect((anonymous.body as any).styleSet).toBeUndefined();
    expect((anonymous.body as any).designCase).toBeUndefined();
    const authorized = await call('GET', `/api/widgets/${id}/html`, undefined, 'Bearer reviewer');
    expect((authorized.body as any).recentPublishedIds).toEqual([]);
    expect((authorized.body as any).styleSet).toContain('04 期刊图版');
    expect((authorized.body as any).designCase.conclusion.text).toBe(TEST_DESIGN_CASE.conclusion);
  });
  test('returns visualContract for a bearer-authenticated caller with no query param (2026-07 widget-visual-review regression)', async () => {
    ctx.writeAuth = (authorization) => authorization === 'Bearer container-bearer-123';
    const c = await call(
      'POST',
      '/api/widgets',
      { agentGroupId: 'g', html: '<h1>x</h1>' },
      'Bearer container-bearer-123',
    );
    const id = (c.body as any).id;
    const r = await call('GET', `/api/widgets/${id}/html`, undefined, 'Bearer container-bearer-123');
    expect(r.status).toBe(200);
    expect((r.body as any).visualContract).toEqual(
      expect.objectContaining({ kind: 'interactive', style: 'interactive-control' }),
    );
  });
  test('omits visualContract for an unauthenticated caller even when writeAuth is configured (anonymous render-page poll stays on the cheap path)', async () => {
    ctx.writeAuth = (authorization) => authorization === 'Bearer container-bearer-123';
    const c = await call(
      'POST',
      '/api/widgets',
      { agentGroupId: 'g', html: '<h1>x</h1>' },
      'Bearer container-bearer-123',
    );
    const id = (c.body as any).id;
    const r = await call('GET', `/api/widgets/${id}/html`);
    expect(r.status).toBe(200);
    expect((r.body as any).visualContract).toBeUndefined();
  });
  test('404 unknown id', async () => {
    const r = await call('GET', '/api/widgets/widget_nope/html');
    expect(r.status).toBe(404);
  });
  test('sanitizes agent full-document emit before serving (regression 2026-05-27 timeline-width bug)', async () => {
    const full =
      '<!DOCTYPE html><html><head><style>body { display: flex; padding: 40px; }</style></head>' +
      '<body><div class="t">x</div></body></html>';
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', html: full });
    const id = (c.body as any).id;
    const r = await call('GET', `/api/widgets/${id}/html`);
    const out = (r.body as any).html as string;
    expect(out).not.toMatch(/<!doctype/i);
    expect(out).not.toMatch(/<\/?body\b/i);
    expect(out).toMatch(/#content\s*\{\s*display:\s*flex/);
    expect(out).toContain('<div class="t">x</div>');
  });
});

describe('GET /widget/:id', () => {
  test('returns HTML page', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', title: 'T' });
    const id = (c.body as any).id;
    const r = await call('GET', `/widget/${id}`);
    expect(r.status).toBe(200);
    expect(r.contentType).toBe('text/html; charset=utf-8');
    expect(r.body as string).toMatch(/<!doctype html>/i);
    expect(r.body as string).toContain(id);
  });
  test('rasterize mode strips chrome', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', title: 'T' });
    const id = (c.body as any).id;
    const r = await call('GET', `/widget/${id}?mode=rasterize`);
    expect(r.body as string).not.toContain('class="theme-seg"');
  });
  test('keeps an already-finalized historical Alma widget readable', async () => {
    const legacy = createWidget(ctx.db, {
      agentGroupId: 'g',
      title: 'Historical specimen',
      html: '<div data-nanoclaw-style="alma-container"><p>Archived policy map</p></div>',
    });
    publishWidget(ctx.db, legacy.id);

    const r = await call('GET', `/widget/${legacy.id}`);
    expect(r.status).toBe(200);
    const source = await call('GET', `/api/widgets/${legacy.id}/html`);
    expect(source.status).toBe(200);
    expect((source.body as any).isStreaming).toBe(false);
    expect((source.body as any).html).toContain('Archived policy map');

    const retry = await call('POST', `/api/widgets/${legacy.id}/finalize`, {});
    expect(retry.status).toBe(200);
    expect((retry.body as any).didFinalize).toBe(false);
  });
});

describe('GET /api/widgets (list)', () => {
  test('401 without secret', async () => {
    const r = await call('GET', '/api/widgets');
    expect(r.status).toBe(401);
  });
  test('200 with bearer', async () => {
    await call('POST', '/api/widgets', { agentGroupId: 'g' });
    const r = await call('GET', '/api/widgets', undefined, 'Bearer secret123');
    expect(r.status).toBe(200);
    expect(Array.isArray((r.body as any).widgets)).toBe(true);
  });
});

describe('POST /api/widgets/:id/send-prompt routes to the owning session', () => {
  test('202 routed=true after invoking routeWidgetPrompt', async () => {
    let captured: any = undefined;
    ctx.routeWidgetPrompt = async (input) => {
      captured = input;
      return true;
    };
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', sessionId: 'sess_abc' });
    const id = (c.body as any).id;
    const r = await call('POST', `/api/widgets/${id}/send-prompt`, { text: 'hi' });
    expect(r.status).toBe(202);
    expect((r.body as any).accepted).toBe(true);
    expect((r.body as any).routed).toBe(true);
    expect((r.body as any).status).toBe('pending');
    expect(captured).toEqual({ widgetId: id, sessionId: 'sess_abc', text: 'hi' });
  });
  test('409 if widget has no session (createdBySession null)', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g' });
    const id = (c.body as any).id;
    const r = await call('POST', `/api/widgets/${id}/send-prompt`, { text: 'hi' });
    expect(r.status).toBe(409);
    expect((r.body as any).error.code).toBe('NO_SESSION');
  });
  test('503 when routeWidgetPrompt callback rejects the request', async () => {
    ctx.routeWidgetPrompt = async () => false;
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', sessionId: 'sess_abc' });
    const id = (c.body as any).id;
    const r = await call('POST', `/api/widgets/${id}/send-prompt`, { text: 'hi' });
    expect(r.status).toBe(503);
    expect((r.body as any).error.code).toBe('ROUTE_UNAVAILABLE');
  });
  test('404 unknown widget', async () => {
    const r = await call('POST', '/api/widgets/widget_00000000000000000000000000000000/send-prompt', { text: 'hi' });
    expect(r.status).toBe(404);
  });
  test('409 and does not route while the prior prompt is pending', async () => {
    let routed = false;
    ctx.getWidgetPromptStatus = async () => ({ status: 'pending', requestedAt: '2026-07-16T14:38:12Z' });
    ctx.routeWidgetPrompt = async () => {
      routed = true;
      return true;
    };
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', sessionId: 'sess_abc' });
    const id = (c.body as any).id;
    const r = await call('POST', `/api/widgets/${id}/send-prompt`, { text: 'again' });
    expect(r.status).toBe(409);
    expect((r.body as any).error.code).toBe('AGENT_BUSY');
    expect((r.body as any).status).toBe('pending');
    expect(routed).toBe(false);
  });
  test('400 for an empty prompt', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', sessionId: 'sess_abc' });
    const r = await call('POST', `/api/widgets/${(c.body as any).id}/send-prompt`, { text: '   ' });
    expect(r.status).toBe(400);
    expect((r.body as any).error.code).toBe('EMPTY_PROMPT');
  });
});

describe('GET /api/widgets/:id/prompt-status', () => {
  test('returns the durable activity state', async () => {
    ctx.getWidgetPromptStatus = async () => ({ status: 'pending', requestedAt: '2026-07-16T14:38:12Z' });
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', sessionId: 'sess_abc' });
    const r = await call('GET', `/api/widgets/${(c.body as any).id}/prompt-status`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'pending', requestedAt: '2026-07-16T14:38:12Z' });
  });
});

describe('GET /api/widgets/:id.png', () => {
  test('409 for a streaming draft without invoking rasterizer', async () => {
    let calls = 0;
    ctx.rasterize = async () => {
      calls++;
      return Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    };
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', title: 'draft' });
    const r = await call('GET', `/api/widgets/${(c.body as any).id}.png`);
    expect(r.status).toBe(409);
    expect((r.body as any).error.code).toBe('WIDGET_STREAMING');
    expect(calls).toBe(0);
  });
  test('200 + image/png on finalized widget', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', title: 't' });
    const id = (c.body as any).id;
    await call('POST', `/api/widgets/${id}/finalize`, { html: '<h1>x</h1>' });
    const r = await call('GET', `/api/widgets/${id}.png`);
    expect(r.status).toBe(200);
    expect(r.contentType).toBe('image/png');
    expect(Buffer.isBuffer(r.body)).toBe(true);
  });
  test('uses the file cache on the second call and renders again once the file is gone', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'widget-png-route-'));
    ctx.pngCache = new WidgetPngCache(dir);
    let calls = 0;
    ctx.rasterize = async () => {
      calls++;
      return Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    };
    try {
      const c = await call('POST', '/api/widgets', { agentGroupId: 'g' });
      const id = (c.body as any).id;
      await call('POST', `/api/widgets/${id}/finalize`, { html: 'x' });
      await call('GET', `/api/widgets/${id}.png`);
      await call('GET', `/api/widgets/${id}.png`);
      expect(calls).toBe(1);
      for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name));
      const r = await call('GET', `/api/widgets/${id}.png`);
      expect(r.status).toBe(200);
      expect(calls).toBe(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  test('404 unknown id', async () => {
    const r = await call('GET', '/api/widgets/widget_00000000000000000000000000000000.png');
    expect(r.status).toBe(404);
  });
  test('503 if rasterizer throws', async () => {
    ctx.rasterize = async () => {
      throw new Error('boom');
    };
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g' });
    const id = (c.body as any).id;
    await call('POST', `/api/widgets/${id}/finalize`, { html: 'x' });
    const r = await call('GET', `/api/widgets/${id}.png`);
    expect(r.status).toBe(503);
  });
  test('renders the publication snapshots, so a later state change does not alter the image', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'widget-png-publication-'));
    ctx.pngCache = new WidgetPngCache(dir);
    const rendered: string[] = [];
    ctx.rasterize = async (url: string) => {
      rendered.push(url);
      return Buffer.from(`png-${rendered.length}`);
    };
    try {
      const c = await call('POST', '/api/widgets', {
        agentGroupId: 'g',
        html: '<p>published view</p>',
        initialState: { view: 'a' },
      });
      const id = (c.body as any).id;
      const published = await call('POST', `/api/widgets/${id}/finalize`, {});
      const publicationId = (published.body as any).publication.id;
      const before = await call('GET', `/api/widgets/${id}.png?publication=${publicationId}`);
      expect(before.headers?.['x-nanoclaw-publication-id']).toBe(publicationId);

      await call('PUT', `/api/widgets/${id}/state`, { state: { view: 'b' } });
      const after = await call('GET', `/api/widgets/${id}.png?publication=${publicationId}`);
      const latest = await call('GET', `/api/widgets/${id}.png`);
      expect((after.body as Buffer).toString()).toBe((before.body as Buffer).toString());
      expect((latest.body as Buffer).toString()).toBe((before.body as Buffer).toString());
      expect(rendered).toHaveLength(1);

      const page = await call('GET', rendered[0]!.replace('http://localhost:3200', ''));
      expect(page.body as string).toContain(`/api/widgets/${id}/html?publication=${publicationId}`);
      expect(page.body as string).toContain(`/api/widgets/${id}/state?publication=${publicationId}`);
      const snapshotState = await call('GET', `/api/widgets/${id}/state?publication=${publicationId}`);
      expect(snapshotState.body).toEqual({ state: { view: 'a' }, version: 1 });
      const currentState = await call('GET', `/api/widgets/${id}/state`);
      expect(currentState.body).toEqual({ state: { view: 'b' }, version: 2 });
      const snapshotHtml = await call('GET', `/api/widgets/${id}/html?publication=${publicationId}`);
      expect((snapshotHtml.body as any).html).toContain('published view');
      expect((snapshotHtml.body as any).isStreaming).toBe(false);

      for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name));
      await call('GET', `/api/widgets/${id}.png?publication=${publicationId}`);
      expect(rendered).toEqual([rendered[0], rendered[0]]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  test('404 for a publication id that does not belong to the widget', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g' });
    const id = (c.body as any).id;
    await call('POST', `/api/widgets/${id}/finalize`, {});
    const r = await call('GET', `/api/widgets/${id}.png?publication=pub_${'0'.repeat(32)}`);
    expect(r.status).toBe(404);
    expect((r.body as any).error.code).toBe('PUBLICATION_NOT_FOUND');
  });
});

describe('GET /widgets (gallery)', () => {
  test('401 (HTML) without key', async () => {
    const r = await call('GET', '/widgets');
    expect(r.status).toBe(401);
    expect(r.contentType).toBe('text/html; charset=utf-8');
    expect(String(r.body)).toMatch(/DASHBOARD_SECRET/);
  });

  test('200 with ?key= renders cards for each widget', async () => {
    const a = await call('POST', '/api/widgets', { agentGroupId: 'g', title: 'First' });
    const b = await call('POST', '/api/widgets', { agentGroupId: 'g', title: 'Second' });
    const idA = (a.body as any).id;
    const idB = (b.body as any).id;
    const r = await call('GET', '/widgets?key=secret123');
    expect(r.status).toBe(200);
    expect(r.contentType).toBe('text/html; charset=utf-8');
    const html = String(r.body);
    expect(html).toMatch(/^<!doctype html>/i);
    expect(html).toContain(`href="/widget/${idA}"`);
    expect(html).toContain(`href="/widget/${idB}"`);
    expect(html).toContain(`/api/widgets/${idA}.png`);
  });

  test('200 with Bearer auth', async () => {
    const r = await call('GET', '/widgets', undefined, 'Bearer secret123');
    expect(r.status).toBe(200);
  });

  test('shows streaming badge for in-flight widgets, none after finalize', async () => {
    await call('POST', '/api/widgets', { agentGroupId: 'g', title: 'Live' });
    const done = await call('POST', '/api/widgets', { agentGroupId: 'g', title: 'Done' });
    await call('POST', `/api/widgets/${(done.body as any).id}/finalize`, {});
    const html = String((await call('GET', '/widgets?key=secret123')).body);
    expect((html.match(/class="badge"/g) ?? []).length).toBe(1);
  });

  test('paginates with a cursor link carrying key (+ agentGroupId filter)', async () => {
    await call('POST', '/api/widgets', { agentGroupId: 'g', title: 'one' });
    await call('POST', '/api/widgets', { agentGroupId: 'g', title: 'two' });
    const html = String((await call('GET', '/widgets?key=secret123&limit=1&agentGroupId=g')).body);
    expect(html).toMatch(/\/widgets\?[^"]*cursor=/);
    expect(html).toContain('key=secret123');
    expect(html).toContain('agentGroupId=g');
  });

  test('empty state when no widgets', async () => {
    const html = String((await call('GET', '/widgets?key=secret123')).body);
    expect(html).toContain('还没有可视化组件');
  });
});

describe('soft-deleted widgets → 410 GONE', () => {
  async function createDeleted(): Promise<string> {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', title: 'T', html: '<p>x</p>' });
    const id = (c.body as any).id as string;
    softDeleteWidget(ctx.db, id);
    return id;
  }

  test('viewer /widget/:id → 410 (distinct from 404 unknown)', async () => {
    const id = await createDeleted();
    const r = await call('GET', `/widget/${id}`);
    expect(r.status).toBe(410);
    expect((r.body as any).error.code).toBe('DELETED');
  });

  test('html poll → 410', async () => {
    const id = await createDeleted();
    expect((await call('GET', `/api/widgets/${id}/html`)).status).toBe(410);
  });

  test('.png → 410 without rasterizing', async () => {
    const id = await createDeleted();
    let rasterized = false;
    ctx.rasterize = async () => {
      rasterized = true;
      return Buffer.from([1]);
    };
    expect((await call('GET', `/api/widgets/${id}.png`)).status).toBe(410);
    expect(rasterized).toBe(false);
  });

  test('PATCH → 410, not the misleading 409-finalized', async () => {
    const id = await createDeleted();
    expect((await call('PATCH', `/api/widgets/${id}`, { html: 'x' })).status).toBe(410);
  });

  test('finalize → 410', async () => {
    const id = await createDeleted();
    expect((await call('POST', `/api/widgets/${id}/finalize`, {})).status).toBe(410);
  });

  test('send-prompt → 410', async () => {
    const id = await createDeleted();
    expect((await call('POST', `/api/widgets/${id}/send-prompt`, { text: 'hi' })).status).toBe(410);
  });

  test('deleted widget disappears from the gallery + JSON list', async () => {
    const id = await createDeleted();
    const html = String((await call('GET', '/widgets?key=secret123')).body);
    expect(html).not.toContain(id);
    const json = await call('GET', '/api/widgets', undefined, 'Bearer secret123');
    expect((json.body as any).widgets.map((w: any) => w.id)).not.toContain(id);
  });
});

describe('onWidgetsChanged list-metadata signal', () => {
  test('fires on create', async () => {
    await call('POST', '/api/widgets', { agentGroupId: 'g' });
    expect(widgetsChanged).toBe(1);
  });

  test('fires on first finalize only — idempotent re-finalize is silent', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g' });
    const id = (c.body as any).id;
    await call('POST', `/api/widgets/${id}/finalize`, {});
    expect(widgetsChanged).toBe(2);
    await call('POST', `/api/widgets/${id}/finalize`, {});
    expect(widgetsChanged).toBe(2);
  });

  test('does NOT fire on PATCH (streaming frames)', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g' });
    const id = (c.body as any).id;
    await call('PATCH', `/api/widgets/${id}`, { html: '<p>2</p>' });
    expect(widgetsChanged).toBe(1);
  });
});

describe('widget state routes (GET/PUT /api/widgets/<id>/state)', () => {
  async function makeWidget() {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<div/>' });
    return (c.body as any).id as string;
  }

  test('GET state defaults to {state:null, version:0}', async () => {
    const id = await makeWidget();
    const r = await call('GET', `/api/widgets/${id}/state`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ state: null, version: 0 });
  });

  test('PUT state persists, bumps version, fires onStateChanged; GET reflects it', async () => {
    const id = await makeWidget();
    const pushes: Array<{ id: string; state: unknown; version: number }> = [];
    ctx.onStateChanged = (wid, state, version) => pushes.push({ id: wid, state, version });

    const p1 = await call('PUT', `/api/widgets/${id}/state`, { state: { xRange: 30 } });
    expect(p1.status).toBe(200);
    expect((p1.body as any).version).toBe(1);
    expect(pushes).toEqual([{ id, state: { xRange: 30 }, version: 1 }]);

    const g = await call('GET', `/api/widgets/${id}/state`);
    expect(g.body).toEqual({ state: { xRange: 30 }, version: 1 });

    const p2 = await call('PUT', `/api/widgets/${id}/state`, { state: { xRange: 5 } });
    expect((p2.body as any).version).toBe(2);
  });

  test('PUT state with a stale expected version → 409 VERSION_MISMATCH', async () => {
    const id = await makeWidget();
    await call('PUT', `/api/widgets/${id}/state`, { state: { a: 1 } });
    const conflict = await call('PUT', `/api/widgets/${id}/state`, { state: { a: 2 }, version: 0 });
    expect(conflict.status).toBe(409);
    expect((conflict.body as any).error.code).toBe('VERSION_MISMATCH');
  });

  test('state routes 404 for unknown widget', async () => {
    const bogus = 'widget_' + '0'.repeat(32);
    expect((await call('GET', `/api/widgets/${bogus}/state`)).status).toBe(404);
    expect((await call('PUT', `/api/widgets/${bogus}/state`, { state: {} })).status).toBe(404);
  });
});

describe('writeAuth gates agent-only create/PATCH/finalize routes', () => {
  beforeEach(() => {
    ctx.writeAuth = (authorization) => authorization === 'Bearer good-token';
  });

  test('create without bearer → 401', async () => {
    const r = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<b/>' });
    expect(r.status).toBe(401);
  });
  test('create with wrong bearer → 401', async () => {
    const r = await call('POST', '/api/widgets', { agentGroupId: 'g' }, 'Bearer nope');
    expect(r.status).toBe(401);
  });
  test('create with valid bearer → 201', async () => {
    const r = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<b/>' }, 'Bearer good-token');
    expect(r.status).toBe(201);
  });
  test('PATCH and finalize also require the bearer', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g' }, 'Bearer good-token');
    const id = (c.body as any).id;
    expect((await call('PATCH', `/api/widgets/${id}`, { html: '<p/>' })).status).toBe(401);
    expect((await call('POST', `/api/widgets/${id}/finalize`, {})).status).toBe(401);
    expect((await call('PATCH', `/api/widgets/${id}`, { html: '<p/>' }, 'Bearer good-token')).status).toBe(200);
  });
  test('browser-reachable state PUT is NOT gated by writeAuth (capability via id)', async () => {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g' }, 'Bearer good-token');
    const id = (c.body as any).id;
    const r = await call('PUT', `/api/widgets/${id}/state`, { state: { xRange: 7 } });
    expect(r.status).toBe(200);
  });
});

describe('style set draws', () => {
  const contract = (kind: string, style: string, body = '<p>Stair-step brackets</p>') =>
    `<div data-nanoclaw-contract="1" data-nanoclaw-kind="${kind}" data-nanoclaw-style="${style}" style="display:contents">${body}</div>`;

  async function draw(seed: string, extra: Record<string, unknown> = {}, agentGroupId = 'g') {
    return rawCall('POST', '/api/widgets/directions', {
      agentGroupId,
      seed,
      topic: 'Tax brackets',
      category: 'function-relation',
      ...extra,
    });
  }

  function rule(directionId: string): void {
    recordDesignCase(ctx.db, directionId, TEST_DESIGN_CASE);
    recordDesignCaseRulings(ctx.db, directionId, TEST_RULINGS, TEST_REVIEWER);
  }

  function publishedWith(choice: StyleChoice): void {
    const widget = createWidget(ctx.db, {
      agentGroupId: 'g',
      html: contract('chart', 'data-chart'),
      artifactKind: 'chart',
      style: { ...choice, drawId: `style_${'0'.repeat(32)}` },
    });
    publishWidget(ctx.db, widget.id);
  }

  test('a draw returns the whole set for the category, the same one on retry', async () => {
    const first = await draw('toolu_style_1');
    expect(first.status).toBe(200);
    const body = first.body as any;
    expect(body.directionId).toMatch(/^style_[0-9a-f]{32}$/);
    expect(body.category).toBe('function-relation');
    expect(body.designCase).toEqual({ status: 'awaiting' });
    expect(body.styleSet).toMatchObject({ id: 'journal', label: '04 期刊图版', icons: 'none' });
    expect(body.styleSet.rootPalette).toContain('--w-paper: #FFFFFF;');
    expect(body.styleSet.sampleUrl).toMatch(
      /^http:\/\/localhost:3200\/widget\/style-sets\/journal(\?variant=[a-z-]+)?$/,
    );
    expect(body.styleSet.sampleHtml).toBe(variantSample(styleSet('journal'), body.styleSet.variable.drawn?.id ?? null));
    expect((await draw('toolu_style_1')).body).toEqual(body);
    ctx.viewerUrlBase = 'https://nano.example.dev';
    expect(((await draw('toolu_style_2')).body as any).styleSet.sampleUrl).toMatch(/^https:\/\/nano\.example\.dev\//);
  });

  test('a seed already used by another group is refused', async () => {
    await draw('toolu_style_seed');
    const reused = await draw('toolu_style_seed', {}, 'other');
    expect(reused.status).toBe(409);
    expect((reused.body as any).error.code).toBe('DIRECTION_SEED_REUSED');
  });

  test('the category, topic and skeleton are checked', async () => {
    const unknown = await draw('toolu_style_cat', { category: 'chart' });
    expect(unknown.status).toBe(400);
    expect((unknown.body as any).error.code).toBe('DIRECTION_INVALID');
    for (const category of STYLE_CATEGORIES) expect((unknown.body as any).error.message).toContain(category);
    expect(((await draw('toolu_style_topic', { topic: 'x' })).body as any).error.code).toBe('DIRECTION_INVALID');

    const bare = await draw('toolu_style_art_1', { category: 'artwork-plate' });
    expect(bare.status).toBe(400);
    expect((bare.body as any).error.message).toContain('single-numbered (单件带编号)');
    const plate = await draw('toolu_style_art_2', { category: 'artwork-plate', skeleton: 'side-by-side' });
    expect(plate.status).toBe(200);
    expect((plate.body as any).styleSet.id).toBe('artwork');
    expect((plate.body as any).styleSet.variable.drawn).toEqual({ id: 'side-by-side', label: '两件并排' });
    const elsewhere = await draw('toolu_style_art_3', { skeleton: 'side-by-side' });
    expect((elsewhere.body as any).error.message).toContain('only to the artwork-plate category');
  });

  test("a draw leaves out the group's last two published sets", async () => {
    publishedWith({ styleSetId: 'nikkei', variantId: null, category: 'quantity-comparison' });
    publishedWith({ styleSetId: 'economist', variantId: null, category: 'quantity-comparison' });
    const first = (await draw('toolu_style_recent_1', { category: 'quantity-comparison' })).body as any;
    expect(first.styleSet.id).toBe('ft');
    const second = (await draw('toolu_style_recent_2', { category: 'quantity-comparison' })).body as any;
    expect(['nikkei', 'economist']).toContain(second.styleSet.id);
    const other = new Set<string>();
    for (let i = 0; i < 30; i++) {
      other.add(
        ((await draw(`toolu_style_other_${i}`, { category: 'quantity-comparison' }, 'h')).body as any).styleSet.id,
      );
    }
    expect([...other].sort()).toEqual([...CATEGORY_STYLE_SETS['quantity-comparison']].sort());
  });

  test('draws made one after another avoid each other before any widget is published', async () => {
    for (let run = 0; run < 8; run++) {
      const group = `g_run_${run}`;
      const sets: string[] = [];
      for (let i = 0; i < 6; i++) {
        const response = await draw(`toolu_style_run_${run}_${i}`, { category: 'quantity-comparison' }, group);
        expect(response.status).toBe(200);
        sets.push((response.body as any).styleSet.id);
      }
      expect(sets[1]).not.toBe(sets[0]);
      for (let i = 2; i < sets.length; i++) expect([sets[i - 1], sets[i - 2]]).not.toContain(sets[i]);
    }
  });

  test('a draw in progress stops counting once its draft is deleted, it goes untouched, or a redraw replaces it', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const choiceOf = (body: any): StyleChoice => ({
      styleSetId: body.styleSet.id,
      variantId: body.styleSet.variable?.drawn?.id ?? null,
      category: body.category,
    });
    const strip = (choices: StyleChoice[]) =>
      choices.map(({ styleSetId, variantId, category }) => ({ styleSetId, variantId, category }));
    async function draft(seed: string, group: string) {
      const body = (await draw(seed, { category: 'quantity-comparison' }, group)).body as any;
      rule(body.directionId);
      const html = styledTestHtml('<p>x</p>', { choice: choiceOf(body) });
      const created = await call('POST', '/api/widgets', { agentGroupId: group, html, directionId: body.directionId });
      expect(created.status).toBe(201);
      return { body, widgetId: (created.body as any).id as string };
    }

    const loose = (await draw('toolu_style_loose', { category: 'quantity-comparison' }, 'g_loose')).body as any;
    expect(strip(listRecentStyles(ctx.db, 'g_loose', 8, { now: Date.now() + DAY - 60_000 }))).toEqual([
      choiceOf(loose),
    ]);
    expect(listRecentStyles(ctx.db, 'g_loose', 8, { now: Date.now() + DAY + 60_000 })).toEqual([]);

    const kept = await draft('toolu_style_kept', 'g_draft');
    expect(strip(listRecentStyles(ctx.db, 'g_draft', 8, { now: Date.now() + 3 * DAY }))).toEqual([choiceOf(kept.body)]);
    softDeleteWidget(ctx.db, kept.widgetId);
    expect(listRecentStyles(ctx.db, 'g_draft', 8)).toEqual([]);

    const shipped = await draft('toolu_style_shipped', 'g_pub');
    publishWidget(ctx.db, shipped.widgetId);
    expect(strip(listRecentStyles(ctx.db, 'g_pub', 8))).toEqual([choiceOf(shipped.body)]);

    const original = (await draw('toolu_style_orig', { category: 'quantity-comparison' }, 'g_redraw')).body as any;
    expect(strip(listRecentStyles(ctx.db, 'g_redraw', 8, { excludeDrawId: original.directionId }))).toEqual([]);
    const redraw = recordStyleDraw(ctx.db, {
      agentGroupId: 'g_redraw',
      seed: 'toolu_style_orig:redraw',
      topic: 'Tax brackets',
      redrawOf: original.directionId,
      draw: () => ({ styleSetId: 'nikkei', variantId: null, category: 'quantity-comparison' }),
    });
    expect(strip(listRecentStyles(ctx.db, 'g_redraw', 8))).toEqual([
      { styleSetId: redraw.styleSetId, variantId: redraw.variantId, category: 'quantity-comparison' },
    ]);
  });

  test('a draw is read back only by its group, and a design case needs the Host reviewer', async () => {
    const body = (await draw('toolu_style_read')).body as any;
    const read = await rawCall('GET', `/api/widgets/directions/${body.directionId}?agentGroupId=g`);
    expect(read.body).toEqual(body);
    const foreign = await rawCall('GET', `/api/widgets/directions/${body.directionId}?agentGroupId=other`);
    expect((foreign.body as any).error.code).toBe('DIRECTION_NOT_FOUND');
    const unavailable = await rawCall('POST', `/api/widgets/directions/${body.directionId}/design-case`, {
      agentGroupId: 'g',
      designCase: TEST_DESIGN_CASE,
    });
    expect(unavailable.status).toBe(503);
    expect(getStyleDraw(ctx.db, body.directionId)!.designCase).toBeNull();
  });

  test('a widget is made only from a ruled draw of its own group and keeps the set and the ruled case', async () => {
    const body = (await draw('toolu_style_create')).body as any;
    const choice: StyleChoice = {
      styleSetId: 'journal',
      variantId: body.styleSet.variable.drawn?.id ?? null,
      category: 'function-relation',
    };
    const html = styledTestHtml('<p>x</p>', { choice });
    const early = await call('POST', '/api/widgets', { agentGroupId: 'g', html, directionId: body.directionId });
    expect((early.body as any).error.code).toBe('DESIGN_CASE_NOT_RULED');
    rule(body.directionId);
    const foreign = await call('POST', '/api/widgets', { agentGroupId: 'other', html, directionId: body.directionId });
    expect((foreign.body as any).error.code).toBe('DIRECTION_NOT_FOUND');

    const created = await call('POST', '/api/widgets', { agentGroupId: 'g', html, directionId: body.directionId });
    expect(created.status).toBe(201);
    const widget = getWidget(ctx.db, (created.body as any).id)!;
    expect(widget.style).toEqual({ ...choice, drawId: body.directionId });
    expect(widget.designCase).toMatchObject({
      designCase: TEST_DESIGN_CASE,
      rulings: TEST_RULINGS,
      ruledBy: TEST_REVIEWER,
    });
  });

  test('infographic, diagram, art and interactive widgets need a style set; chart, mockup and map do not', async () => {
    for (const [kind, style] of [
      ['diagram', 'semantic-diagram'],
      ['infographic', 'directed'],
      ['art', 'visual-art'],
      ['interactive', 'interactive-control'],
    ]) {
      const rejected = await rawCall('POST', '/api/widgets', { agentGroupId: 'g', html: contract(kind!, style!) });
      expect(rejected.status, kind).toBe(400);
      expect((rejected.body as any).error.code).toBe('DIRECTION_REQUIRED');
      expect((rejected.body as any).error.message).toContain('choose_widget_direction');
    }
    for (const [kind, style] of [
      ['chart', 'data-chart'],
      ['mockup', 'interface-mockup'],
      ['map', 'geographic-map'],
    ]) {
      const created = await rawCall('POST', '/api/widgets', { agentGroupId: 'g', html: contract(kind!, style!) });
      expect(created.status, kind).toBe(201);
      expect(getWidget(ctx.db, (created.body as any).id)!.style).toBeNull();
    }
  });

  test('a widget created before style sets keeps working', async () => {
    const legacy = createWidget(ctx.db, {
      agentGroupId: 'g',
      html: contract('diagram', 'semantic-diagram', '<p>legacy</p>'),
      artifactKind: 'diagram',
    });
    const revised = await call('PATCH', `/api/widgets/${legacy.id}`, {
      html: contract('diagram', 'semantic-diagram', '<p>legacy, revised</p>'),
    });
    expect(revised.status).toBe(200);
    expect(getWidget(ctx.db, legacy.id)).toMatchObject({ style: null, designCase: null });
  });

  test('a style-set widget may use literal colors from its set only, at creation and in revisions', async () => {
    const offSet = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html: styledTestHtml('<p style="color: #123456">x</p>'),
    });
    expect(offSet.status).toBe(400);
    expect((offSet.body as any).error.code).toBe('THEME_TOKEN_REQUIRED');
    expect((offSet.body as any).error.message).toContain('#123456');
    const inSet = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html: styledTestHtml('<div style="height: 1px; background: #9A9A9A"></div>'),
    });
    expect(inSet.status).toBe(201);
    const id = (inSet.body as any).id;
    const revised = await call('PATCH', `/api/widgets/${id}`, {
      html: styledTestHtml('<svg><circle r="4" fill="#0072B3"/></svg>'),
    });
    expect(revised.status).toBe(400);
    expect((revised.body as any).error.message).toContain('#0072B3');
    expect((await call('PATCH', `/api/widgets/${id}`, { html: styledTestHtml('<p>ok</p>') })).status).toBe(200);
  });

  test('fixed paper is allowed only on a style-set widget, with single colors', async () => {
    const fixedPaper = styledTestHtml('<p>FT</p>')
      .replace(/^<div[^>]*>/, '')
      .replace(/<\/div>$/, '');
    const without = await call('POST', '/api/widgets', { agentGroupId: 'g', html: chart(fixedPaper) });
    expect(without.status).toBe(400);
    expect((without.body as any).error.message).toMatch(/only on a widget made to a drawn style set/);

    const lightDark = styledTestHtml('<p>x</p>').replace(
      /--w-paper:\s*#FFFFFF/i,
      '--w-paper: light-dark(#FFFFFF, #202020)',
    );
    const rejected = await call('POST', '/api/widgets', { agentGroupId: 'g', html: lightDark });
    expect(rejected.status).toBe(400);
    expect((rejected.body as any).error.message).toMatch(/one color instead of light-dark/);
  });

  test('a directed infographic needs a style set and skips the specimen structure', async () => {
    const directed = contract('infographic', 'directed');
    const without = await rawCall('POST', '/api/widgets', { agentGroupId: 'g', html: directed });
    expect((without.body as any).error.code).toBe('DIRECTION_REQUIRED');
    const created = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html: styledTestHtml('<p>Stair-step brackets</p>', { kind: 'infographic' }),
      directionId: ruledTestDraw(ctx.db, 'g'),
    });
    expect(created.status).toBe(201);
  });

  test("a set's sample and a draw's sketch render as static pages", async () => {
    const sample = await rawCall('GET', '/api/widgets/style-sets/journal/sample?variant=two-stacked');
    expect(sample.body).toEqual({ html: variantSample(styleSet('journal'), 'two-stacked'), isStreaming: false });
    expect((await rawCall('GET', '/api/widgets/style-sets/journal/sample?variant=pink')).status).toBe(404);
    expect((await rawCall('GET', '/api/widgets/style-sets/bauhaus/sample')).status).toBe(404);
    const page = await rawCall('GET', '/widget/style-sets/journal?variant=two-stacked');
    expect(page.status).toBe(200);
    expect(String(page.body)).toContain('<title>04 期刊图版：样张</title>');
    expect(String(page.body)).toContain('/api/widgets/style-sets/journal/sample?variant=two-stacked');
    expect((await rawCall('GET', '/widget/style-sets/bauhaus')).status).toBe(404);
    expect(String((await rawCall('GET', '/widget/style-sets/isotype')).body)).toContain('id=&quot;iso-person&quot;');

    const body = (await draw('toolu_style_sketch')).body as any;
    expect((await rawCall('GET', `/widget/style-sketches/${body.directionId}`)).status).toBe(404);
    rule(body.directionId);
    const sketch = await rawCall('GET', `/widget/style-sketches/${body.directionId}`);
    expect(sketch.status).toBe(200);
    expect(String(sketch.body)).toContain(`/api/widgets/style-sketches/${body.directionId}`);
    expect((await rawCall('GET', `/api/widgets/style-sketches/${body.directionId}`)).body).toEqual({
      html: TEST_DESIGN_CASE.sketchHtml,
      isStreaming: false,
    });
  });
});

describe('two-layer visual review', () => {
  const palette =
    '<style>:root{--w-paper:light-dark(#faf8f5,#1a1815);--w-ink:light-dark(#2a2520,#e8e3dd);' +
    '--w-ink-muted:light-dark(#5a5550,#b8b3ad);--w-rule:light-dark(#8a8580,#6a6560);--w-accent:light-dark(#b03020,#e07060)}</style>' +
    '<p style="color:var(--w-ink)">Palette widget</p>';
  const pass = { status: 'pass', justification: 'Rendered screenshot shows a clear, accurate, and legible result.' };
  const shots: string[] = [];

  beforeEach(() => {
    ctx.requireVisualReview = true;
    shots.length = 0;
    ctx.rasterize = async (url: string) => {
      shots.push(url);
      return Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    };
  });

  test('aesthetics alone does not block publishing', async () => {
    const id = ((await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>Plain</p>' })).body as any).id;
    const shot = await call('POST', `/api/widgets/${id}/review-screenshot`, {});
    const review = await submitHostReview(id, {
      screenshotId: shot.headers?.['x-nanoclaw-screenshot-id'],
      design: pass,
      informationAccuracy: pass,
      aesthetics: { status: 'revise', justification: 'Competent but looks like every other dashboard card.' },
    });
    expect((review.body as any).status).toBe('pass');
    expect((review.body as any).designLayer.followsDirection.answer).toBe(true);
    expect((review.body as any).designLayer.looksDefault).toBeUndefined();
    expect((await call('POST', `/api/widgets/${id}/finalize`, {})).status).toBe(200);
  });

  test('a copy-tone revise blocks publishing and must say which sentences to change', async () => {
    const id = (
      (await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>教学假设，非实测</p>' })).body as any
    ).id;
    const shot = await call('POST', `/api/widgets/${id}/review-screenshot`, {});
    const body = {
      screenshotId: shot.headers?.['x-nanoclaw-screenshot-id'],
      design: pass,
      informationAccuracy: pass,
      aesthetics: pass,
      copyTone: { status: 'revise', justification: 'The footer reads 教学假设，非实测 under the figure.' },
    };
    const silent = await submitHostReview(id, body);
    expect((silent.body as any).error.code).toBe('REVISION_INSTRUCTIONS_REQUIRED');

    const review = await submitHostReview(id, {
      ...body,
      revisionInstructions: 'Delete the footer sentence 教学假设，非实测.',
    });
    expect((review.body as any).status).toBe('revise');
    expect((review.body as any).copyTone.status).toBe('revise');
    const row = ctx.db
      .prepare('SELECT copy_status, copy_justification FROM widget_visual_reviews WHERE widget_id=?')
      .get(id) as { copy_status: string; copy_justification: string };
    expect(row).toEqual({ copy_status: 'revise', copy_justification: body.copyTone.justification });
    const blocked = await call('POST', `/api/widgets/${id}/finalize`, {});
    expect(blocked.status).toBe(409);
    expect((blocked.body as any).error.code).toBe('VISUAL_REVIEW_INCOMPLETE');
    expect((blocked.body as any).error.message).toContain('教学假设，非实测');
  });

  test('a review without a copy-tone verdict is rejected', async () => {
    const id = ((await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>Plain</p>' })).body as any).id;
    const shot = await call('POST', `/api/widgets/${id}/review-screenshot`, {});
    const review = await submitRawHostReview(id, {
      screenshotId: shot.headers?.['x-nanoclaw-screenshot-id'],
      design: pass,
      informationAccuracy: pass,
      aesthetics: pass,
      kindClassification: {
        observedKind: 'interactive',
        matchesDeclaredKind: true,
        justification: 'The rendered interaction matches the declared interactive artifact kind.',
      },
      styleCompliance: { ...pass, almaLikeComposition: false },
      designLayer: DESIGN_LAYER,
    });
    expect(review.status).toBe(400);
    expect((review.body as any).error.code).toBe('INVALID_VISUAL_REVIEW');
  });

  test('a passing review recorded before copy tone was judged cannot publish a draft', async () => {
    const id = ((await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>Plain</p>' })).body as any).id;
    const shot = await call('POST', `/api/widgets/${id}/review-screenshot`, {});
    const review = await submitHostReview(id, {
      screenshotId: shot.headers?.['x-nanoclaw-screenshot-id'],
      design: pass,
      informationAccuracy: pass,
      aesthetics: pass,
    });
    expect((review.body as any).status).toBe('pass');
    ctx.db
      .prepare('UPDATE widget_visual_reviews SET copy_status=NULL, copy_justification=NULL WHERE widget_id=?')
      .run(id);

    const blocked = await call('POST', `/api/widgets/${id}/finalize`, {});
    expect(blocked.status).toBe(409);
    expect((blocked.body as any).error.code).toBe('VISUAL_REVIEW_REQUIRED');
    expect((blocked.body as any).error.message).toContain('copy-tone');
  });

  test('a theme-following palette needs a dark capture of the same revision', async () => {
    const id = createUnstyled(palette);
    const light = await call('POST', `/api/widgets/${id}/review-screenshot`, {});
    const lightId = light.headers?.['x-nanoclaw-screenshot-id'];
    const body = { screenshotId: lightId, design: pass, informationAccuracy: pass, aesthetics: pass };

    const missing = await submitHostReview(id, body);
    expect((missing.body as any).error.code).toBe('DARK_SCREENSHOT_REQUIRED');

    const notDark = await submitHostReview(id, { ...body, darkScreenshotId: lightId });
    expect((notDark.body as any).error.code).toBe('VISUAL_REVIEW_STALE');

    const dark = await call('POST', `/api/widgets/${id}/review-screenshot`, { theme: 'dark' });
    expect(dark.headers?.['x-nanoclaw-theme']).toBe('dark');
    expect(shots.at(-1)).toContain('theme=dark');
    const darkId = dark.headers?.['x-nanoclaw-screenshot-id'];
    const onlyDark = await submitHostReview(id, {
      ...body,
      screenshotId: darkId,
      darkScreenshotId: darkId,
    });
    expect((onlyDark.body as any).error.code).toBe('VISUAL_REVIEW_STALE');
    expect((onlyDark.body as any).error.message).toContain('light-theme');
    const review = await submitHostReview(id, {
      ...body,
      darkScreenshotId: dark.headers?.['x-nanoclaw-screenshot-id'],
    });
    expect((review.body as any).status).toBe('pass');
  });

  test('a dark capture requested under a former flavor name is a dark-theme capture', async () => {
    const id = createUnstyled(palette);
    const light = await call('POST', `/api/widgets/${id}/review-screenshot`, { theme: 'latte' });
    expect(light.headers?.['x-nanoclaw-theme']).toBe('light');
    const dark = await call('POST', `/api/widgets/${id}/review-screenshot`, { theme: 'mocha' });
    expect(dark.status).toBe(200);
    expect(dark.headers?.['x-nanoclaw-theme']).toBe('dark');
    expect(shots.at(-1)).toContain('theme=dark');
    const review = await submitHostReview(id, {
      screenshotId: light.headers?.['x-nanoclaw-screenshot-id'],
      darkScreenshotId: dark.headers?.['x-nanoclaw-screenshot-id'],
      design: pass,
      informationAccuracy: pass,
      aesthetics: pass,
    });
    expect((review.body as any).status).toBe('pass');
    const unknown = await call('POST', `/api/widgets/${id}/review-screenshot`, { theme: 'solarized' });
    expect(unknown.status).toBe(400);
    expect((unknown.body as any).error.code).toBe('INVALID_THEME');
  });

  test('the review render uses the requested theme', async () => {
    const id = createUnstyled(palette);
    const page = await call('GET', `/widget/${id}?mode=review&theme=dark`);
    expect(String(page.body)).toContain('<html data-theme="dark"');
    const legacy = await call('GET', `/widget/${id}?mode=review&theme=frappe`);
    expect(String(legacy.body)).toContain('<html data-theme="dark"');
    const viewer = await call('GET', `/widget/${id}?theme=dark`);
    expect(String(viewer.body)).not.toContain('<html data-theme="dark"');
    const unset = await call('GET', `/widget/${id}?mode=review`);
    expect(String(unset.body)).toContain('<html data-theme="light"');
    for (const name of ['light', 'latte']) {
      expect(String((await call('GET', `/widget/${id}?mode=review&theme=${name}`)).body)).toContain(
        '<html data-theme="light"',
      );
    }
    for (const name of ['macchiato', 'mocha']) {
      expect(String((await call('GET', `/widget/${id}?mode=review&theme=${name}`)).body)).toContain(
        '<html data-theme="dark"',
      );
    }
  });

  test('the review render rejects an unknown theme like the screenshot request does', async () => {
    const id = createUnstyled(palette);
    for (const name of ['solarized', '', 'Mocha']) {
      const page = await call('GET', `/widget/${id}?mode=review&theme=${name}`);
      expect(page.status).toBe(400);
      expect((page.body as any).error.code).toBe('INVALID_THEME');
    }
    expect((await call('GET', `/widget/${id}?theme=solarized`)).status).toBe(200);
  });
});

describe('review feedback, author answers and the review record', () => {
  const pass = { status: 'pass', justification: 'Rendered screenshot shows a clear, accurate, and legible result.' };
  const copyRevise = { status: 'revise', justification: 'The footer reads 教学假设，非实测 under the chart.' };

  beforeEach(() => {
    ctx.requireVisualReview = true;
  });

  async function shoot(id: string, body: Record<string, unknown> = {}) {
    const shot = await call('POST', `/api/widgets/${id}/review-screenshot`, body);
    expect(shot.status).toBe(200);
    return shot.headers!['x-nanoclaw-screenshot-id'];
  }

  async function review(id: string, body: Record<string, unknown>) {
    return submitHostReview(id, {
      screenshotId: await shoot(id),
      design: pass,
      informationAccuracy: pass,
      aesthetics: pass,
      ...body,
    });
  }

  async function context(id: string) {
    return (await call('GET', `/api/widgets/${id}/html?include=visualContract`)).body as any;
  }

  test('items are numbered per widget and typed by dimension', async () => {
    const created = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>Chart</p>' });
    const id = (created.body as any).id;
    const first = await review(id, {
      copyTone: copyRevise,
      revisionInstructions: 'Delete the footer sentence 教学假设，非实测.',
      feedback: [
        { dimension: 'copyTone', text: 'Delete the footer sentence 教学假设，非实测.' },
        { dimension: 'aesthetics', text: 'Let the accent colour reach the headline number.' },
      ],
    });
    expect(first.status).toBe(200);
    expect((first.body as any).status).toBe('revise');
    expect((first.body as any).feedback).toEqual([
      { id: 'F1', kind: 'blocking', dimension: 'copyTone', text: 'Delete the footer sentence 教学假设，非实测.' },
      { id: 'F2', kind: 'advice', dimension: 'aesthetics', text: 'Let the accent colour reach the headline number.' },
    ]);
    expect((await context(id)).feedbackAwaitingResponse.map((item: any) => item.id)).toEqual(['F1', 'F2']);
  });

  test('a blocking item needs a revised correctness verdict, and each revised verdict needs an item', async () => {
    const created = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>Chart</p>' });
    const id = (created.body as any).id;
    const onPassing = await review(id, {
      feedback: [{ dimension: 'design', text: 'Increase the title weight for hierarchy.' }],
    });
    expect(onPassing.status).toBe(400);
    expect((onPassing.body as any).error.code).toBe('INVALID_REVIEW_FEEDBACK');
    const missing = await review(id, {
      copyTone: copyRevise,
      revisionInstructions: 'Delete the footer sentence 教学假设，非实测.',
      feedback: [],
    });
    expect(missing.status).toBe(400);
    expect((missing.body as any).error.message).toContain('copyTone');
  });

  test('a revision answers every open item; blocking items cannot be declined', async () => {
    const created = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>Chart</p>' });
    const id = (created.body as any).id;
    await review(id, {
      copyTone: copyRevise,
      revisionInstructions: 'Delete the footer sentence 教学假设，非实测.',
      feedback: [
        { dimension: 'copyTone', text: 'Delete the footer sentence 教学假设，非实测.' },
        { dimension: 'designLayer', text: 'Move the annotation next to the curve bend.' },
      ],
    });
    const silent = await call('PATCH', `/api/widgets/${id}`, { html: '<p>Chart v2</p>' });
    expect(silent.status).toBe(409);
    expect((silent.body as any).error.code).toBe('FEEDBACK_RESPONSE_REQUIRED');
    expect((silent.body as any).error.message).toContain('F1');

    const partial = await call('PATCH', `/api/widgets/${id}`, {
      html: '<p>Chart v2</p>',
      feedbackResponses: [{ id: 'F1', decision: 'adopt', note: 'Deleted the footer.' }],
    });
    expect(partial.status).toBe(409);
    expect((partial.body as any).error.message).toContain('F2');

    const declinedBlocking = await call('PATCH', `/api/widgets/${id}`, {
      html: '<p>Chart v2</p>',
      feedbackResponses: [
        { id: 'F1', decision: 'decline', note: 'I prefer the footer.' },
        { id: 'F2', decision: 'adopt', note: 'Moved the annotation.' },
      ],
    });
    expect(declinedBlocking.status).toBe(400);
    expect((declinedBlocking.body as any).error.code).toBe('INVALID_FEEDBACK_RESPONSES');
    expect(getWidget(ctx.db, id)!.htmlRevision).toBe(1);

    const answered = await call('PATCH', `/api/widgets/${id}`, {
      html: '<p>Chart v2</p>',
      feedbackResponses: [
        { id: 'F1', decision: 'adopt', note: 'Deleted the footer.' },
        { id: 'F2', decision: 'decline', note: 'The annotation already sits at the bend.' },
      ],
    });
    expect(answered.status).toBe(200);
    const awaiting = (await context(id)).feedbackAwaitingCheck;
    expect(awaiting).toEqual([
      expect.objectContaining({
        id: 'F1',
        response: { decision: 'adopt', note: 'Deleted the footer.', source: 'revision', htmlRevision: 2 },
      }),
      expect.objectContaining({ id: 'F2', response: expect.objectContaining({ decision: 'decline' }) }),
    ]);
  });

  test('the next review checks every answer; an unresolved blocking item keeps the draft in revision', async () => {
    const id = createUnstyled('<p>Chart</p>');
    await review(id, {
      copyTone: copyRevise,
      revisionInstructions: 'Delete the footer sentence 教学假设，非实测.',
      feedback: [{ dimension: 'copyTone', text: 'Delete the footer sentence 教学假设，非实测.' }],
    });
    await call('PATCH', `/api/widgets/${id}`, {
      html: '<p>Chart v2</p>',
      feedbackResponses: [{ id: 'F1', decision: 'adopt', note: 'Deleted the footer.' }],
    });

    const unchecked = await review(id, { feedback: [] });
    expect(unchecked.status).toBe(400);
    expect((unchecked.body as any).error.code).toBe('FEEDBACK_CHECKS_REQUIRED');
    const wrongOutcome = await review(id, {
      feedback: [],
      priorFeedbackChecks: [{ id: 'F1', outcome: 'reason_accepted', justification: 'The footer line is gone now.' }],
    });
    expect(wrongOutcome.status).toBe(400);

    const notDone = await review(id, {
      feedback: [],
      priorFeedbackChecks: [
        { id: 'F1', outcome: 'not_implemented', justification: 'The footer still reads 教学假设 below the axis.' },
      ],
    });
    expect((notDone.body as any).status).toBe('revise');
    expect((notDone.body as any).reopened).toEqual(['F1']);
    expect((await call('POST', `/api/widgets/${id}/finalize`, {})).status).toBe(409);
    expect((await context(id)).feedbackAwaitingResponse.map((item: any) => item.id)).toEqual(['F1']);

    await call('PATCH', `/api/widgets/${id}`, {
      html: '<p>Chart v3</p>',
      feedbackResponses: [{ id: 'F1', decision: 'adopt', note: 'Removed the remaining footer line.' }],
    });
    const done = await review(id, {
      feedback: [{ dimension: 'aesthetics', text: 'Let the accent colour reach the headline number.' }],
      priorFeedbackChecks: [
        { id: 'F1', outcome: 'implemented', justification: 'The footer now names the source only.' },
      ],
    });
    expect((done.body as any).status).toBe('pass');
    expect((done.body as any).feedback.map((item: any) => item.id)).toEqual(['F2']);

    const undeclined = await call('POST', `/api/widgets/${id}/finalize`, {});
    expect(undeclined.status).toBe(409);
    expect((undeclined.body as any).error.code).toBe('FEEDBACK_RESPONSE_REQUIRED');
    const adoptedAtPublish = await call('POST', `/api/widgets/${id}/finalize`, {
      declinedAdvice: [{ id: 'F2', decision: 'adopt', note: 'Will do it later.' }],
    });
    expect(adoptedAtPublish.status).toBe(400);
    const published = await call('POST', `/api/widgets/${id}/finalize`, {
      declinedAdvice: [{ id: 'F2', note: 'The headline stays ink; the accent marks the curve only.' }],
    });
    expect(published.status).toBe(200);
    const publicationId = (published.body as any).publication.id;
    const stored = ctx.db
      .prepare(`SELECT source, publication_id FROM widget_feedback_responses ORDER BY id DESC LIMIT 1`)
      .get() as any;
    expect(stored).toEqual({ source: 'publication', publication_id: publicationId });

    const viewer = String((await call('GET', `/widget/${id}`)).body);
    expect(viewer).toContain(
      '3 次评审，2 次修订，最后在第 3 版通过并发布。2 条意见中 1 条已落实，1 条建议在发布时没有采纳。',
    );
    expect(viewer).toContain('评审第 2 版。复核 1 条，F1 未落实；没有提出新意见');
    expect(viewer).toContain('阻断意见，作者需要再修订一次');
    expect(viewer).toContain('评审第 3 版。复核 1 条，已落实；另提 1 条建议');
    expect(viewer).toContain('作者发布第 3 版，没有采纳 1 条建议');
    expect(viewer).toContain('建议不影响发布。发布后没有再评审，这条理由没有经过复核。');
    expect(viewer).toContain('改了两次。第 2 次评审判未落实，第 3 次评审确认');
    expect(viewer).toContain('六项全部通过');
  });

  test('a review cannot start while an item is unanswered, even after a state-only change', async () => {
    const created = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html: '<p>Slider</p>',
      initialState: { value: 1 },
    });
    const id = (created.body as any).id;
    await review(id, { feedback: [{ dimension: 'aesthetics', text: 'Give the slider track more contrast.' }] });
    await call('PUT', `/api/widgets/${id}/state`, { state: { value: 2 } });
    const blocked = await review(id, { feedback: [] });
    expect(blocked.status).toBe(409);
    expect((blocked.body as any).error.code).toBe('FEEDBACK_RESPONSE_REQUIRED');
  });

  test('declared review views render the draft under their own state and bind to the review', async () => {
    const urls: string[] = [];
    ctx.rasterize = async (url: string) => {
      urls.push(url);
      return Buffer.from(url);
    };
    const created = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html: '<p>Discount</p>',
      initialState: { discount: 0 },
    });
    const id = (created.body as any).id;
    const main = await shoot(id);
    const viewShot = await call('POST', `/api/widgets/${id}/review-screenshot`, {
      view: { label: '折扣 30%', state: { discount: 30 } },
    });
    expect(viewShot.status).toBe(200);
    expect(decodeURIComponent(viewShot.headers!['x-nanoclaw-review-view'])).toBe('折扣 30%');
    expect(viewShot.headers!['x-nanoclaw-state-version']).toBe('1');
    const sha = urls.at(-1)!.match(/stateSnapshot=([0-9a-f]{64})/)![1];
    expect((await call('GET', `/api/widgets/${id}/state?stateSnapshot=${sha}`)).body).toEqual({
      state: { discount: 30 },
      version: 0,
    });
    expect((await call('GET', `/api/widgets/${id}/state`)).body).toEqual({ state: { discount: 0 }, version: 1 });
    const reviewPage = await call('GET', `/widget/${id}?mode=review&stateSnapshot=${sha}`);
    expect(String(reviewPage.body)).toContain(`state?stateSnapshot=${sha}`);

    const mainAsView = await submitHostReview(id, {
      screenshotId: main,
      design: pass,
      informationAccuracy: pass,
      aesthetics: pass,
      feedback: [],
      viewScreenshotIds: [main],
    });
    expect(mainAsView.status).toBe(409);
    const judged = await submitHostReview(id, {
      screenshotId: main,
      design: pass,
      informationAccuracy: pass,
      aesthetics: pass,
      feedback: [],
      viewScreenshotIds: [viewShot.headers!['x-nanoclaw-screenshot-id']],
    });
    expect(judged.status).toBe(200);
    expect((judged.body as any).viewScreenshotIds).toHaveLength(1);

    const plain = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>No state</p>' });
    const noState = await call('POST', `/api/widgets/${(plain.body as any).id}/review-screenshot`, {
      view: { label: 'other', state: { a: 1 } },
    });
    expect(noState.status).toBe(400);
    expect((noState.body as any).error.code).toBe('REVIEW_VIEW_REQUIRES_STATE');
  });

  test('a review view capture cannot stand in for the main capture of the current state', async () => {
    const created = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html: '<p>Value</p>',
      initialState: { value: 999 },
    });
    const id = (created.body as any).id;
    const view = await call('POST', `/api/widgets/${id}/review-screenshot`, {
      view: { label: 'one', state: { value: 1 } },
    });
    const viewId = view.headers!['x-nanoclaw-screenshot-id'];
    const forged = await submitHostReview(id, {
      screenshotId: viewId,
      design: pass,
      informationAccuracy: pass,
      aesthetics: pass,
      feedback: [],
    });
    expect(forged.status).toBe(409);
    expect((forged.body as any).error.code).toBe('VISUAL_REVIEW_STALE');
    expect((await call('POST', `/api/widgets/${id}/finalize`, {})).status).toBe(409);

    const main = await shoot(id);
    ctx.db.prepare('UPDATE widget_screenshot_captures SET state_sha256=? WHERE id=?').run('0'.repeat(64), main);
    const mismatched = await submitHostReview(id, {
      screenshotId: main,
      design: pass,
      informationAccuracy: pass,
      aesthetics: pass,
      feedback: [],
    });
    expect(mismatched.status).toBe(409);

    const honest = await submitHostReview(id, {
      screenshotId: await shoot(id),
      design: pass,
      informationAccuracy: pass,
      aesthetics: pass,
      feedback: [],
      viewScreenshotIds: [viewId],
    });
    expect(honest.status).toBe(200);
    expect((honest.body as any).status).toBe('pass');
    const published = await call('POST', `/api/widgets/${id}/finalize`, {});
    expect((published.body as any).publication.stateVersion).toBe(1);
    expect(
      (await call('GET', `/api/widgets/${id}/state?publication=${(published.body as any).publication.id}`)).body,
    ).toEqual({ state: { value: 999 }, version: 1 });
  });

  test('reviewed versions are kept as HTML and state snapshots, redrawn without PNGs, and cleared on delete', async () => {
    const created = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html: '<p>First</p>',
      initialState: { step: 1 },
    });
    const id = (created.body as any).id;
    const first = await shoot(id);
    await shoot(id);
    await call('PATCH', `/api/widgets/${id}`, { html: '<p>Second</p>' });
    await shoot(id);
    const counts = () =>
      ctx.db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM widget_review_html_snapshots WHERE widget_id=?) AS html,
                  (SELECT COUNT(*) FROM widget_review_state_snapshots WHERE widget_id=?) AS state`,
        )
        .get(id, id) as { html: number; state: number };
    expect(counts()).toEqual({ html: 2, state: 1 });

    const old = await call('GET', `/api/widgets/${id}/html?capture=${first}`);
    expect((old.body as any).html).toContain('First');
    expect((old.body as any).isStreaming).toBe(false);
    expect((await call('GET', `/api/widgets/${id}/state?capture=${first}`)).body).toEqual({
      state: { step: 1 },
      version: 1,
    });
    const snapshotPage = await call('GET', `/widget/${id}?mode=snapshot&capture=${first}`);
    expect(snapshotPage.status).toBe(200);
    expect(String(snapshotPage.body)).toContain(`html?capture=${first}`);
    expect((await call('GET', `/widget/${id}?mode=snapshot&capture=screenshot_missing`)).status).toBe(404);
    const tables = ctx.db.prepare(`SELECT sql FROM sqlite_master WHERE sql LIKE '%png%'`).all() as any[];
    expect(tables.every((row) => !/png_bytes|png_blob/i.test(row.sql))).toBe(true);

    softDeleteWidget(ctx.db, id);
    expect(counts()).toEqual({ html: 0, state: 0 });
  });

  test('a published widget reviewed before itemized feedback says the record is missing', async () => {
    const id = createWidget(ctx.db, {
      agentGroupId: 'g',
      html: '<div data-nanoclaw-contract="1" data-nanoclaw-kind="interactive" data-nanoclaw-style="interactive-control" style="display:contents"><p>Old</p></div>',
      artifactKind: 'interactive',
    }).id;
    await review(id, {});
    await call('POST', `/api/widgets/${id}/finalize`, {});
    const viewer = String((await call('GET', `/widget/${id}`)).body);
    expect(viewer).toContain('这件作品评审时还没有记录逐条意见和作者回应。');
    expect(viewer).toContain('作者回应未记录');
    expect(viewer).toContain('这件作品创建时没有抽选风格。');
  });
});

describe('reviewer identity on record', () => {
  async function draft(): Promise<string> {
    const created = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>Synthetic draft</p>' });
    return (created.body as { id: string }).id;
  }

  test('a review without its reviewer and author is refused', async () => {
    const id = await draft();
    const response = await recordHostReview(ctx, id, { screenshotId: 'x' });
    expect(response.status).toBe(400);
    expect((response.body as any).error.code).toBe('INVALID_REVIEWER');
  });

  test("a review by the author's own family is refused", async () => {
    const id = await draft();
    const response = await recordHostReview(ctx, id, {
      screenshotId: 'x',
      reviewer: { route: 'claude-oauth', model: 'claude-opus-5-5' },
      author: { route: 'claude-api', model: 'claude-sonnet-4-6' },
    });
    expect(response.status).toBe(409);
    expect((response.body as any).error.code).toBe('SAME_FAMILY_REVIEWER');
    const gateway = await recordHostReview(ctx, id, {
      screenshotId: 'x',
      reviewer: { route: 'codex-oauth', model: 'gpt-6.1-sol' },
      author: { route: 'claude-api', model: 'auto/gpt-6.1-sol' },
    });
    expect(gateway.status).toBe(409);
  });
});

describe('rewriting a published widget', () => {
  async function published(body: Record<string, unknown> = {}): Promise<{ id: string; publicationId: string }> {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>first text</p>', ...body });
    const id = (c.body as any).id as string;
    const p = await call('POST', `/api/widgets/${id}/finalize`, {});
    return { id, publicationId: (p.body as any).publication.id };
  }

  test('the old widget stays current until the rewrite is published, then its link opens the rewrite', async () => {
    const old = await published({ sessionId: 'sess-a' });
    const c = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html: '<p>clearer text</p>',
      replacesWidgetId: old.id,
    });
    expect(c.status).toBe(201);
    const rewrite = (c.body as any).id as string;

    expect((await call('GET', `/widget/${old.id}`)).status).toBe(200);
    expect(listWidgets(ctx.db).widgets.map((w) => w.id)).toContain(old.id);

    const p = await call('POST', `/api/widgets/${rewrite}/finalize`, {});
    expect(p.status).toBe(200);
    expect((p.body as any).replaced).toEqual({
      widgetId: old.id,
      attachmentMessageId: `msg-${old.publicationId}`,
      sessionId: 'sess-a',
    });

    const viewer = await call('GET', `/widget/${old.id}?theme=dark`);
    expect(viewer.status).toBe(302);
    expect(viewer.headers?.Location).toBe(`${rewrite}?theme=dark`);
    expect((await call('GET', `/widget/${old.id}?mode=rasterize&publication=${old.publicationId}`)).status).toBe(200);
    const listed = listWidgets(ctx.db).widgets.map((w) => w.id);
    expect(listed).toContain(rewrite);
    expect(listed).not.toContain(old.id);
    expect(countWidgets(ctx.db).total).toBe(1);
  });

  test('a rewrite that is never published leaves the old widget as it was', async () => {
    ctx.requireVisualReview = true;
    const old = createWidget(ctx.db, { agentGroupId: 'g', html: '<p>x</p>' });
    publishWidget(ctx.db, old.id);
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>y</p>', replacesWidgetId: old.id });
    const r = await call('POST', `/api/widgets/${(c.body as any).id}/finalize`, {});
    expect(r.status).toBe(409);
    expect((r.body as any).error.code).toBe('VISUAL_REVIEW_REQUIRED');
    expect(getWidget(ctx.db, old.id)?.replacedByWidgetId).toBeNull();
    expect((await call('GET', `/widget/${old.id}`)).status).toBe(200);
  });

  test('a publish retried after a lost response still names the replaced widget', async () => {
    const old = await published({ sessionId: 'sess-a' });
    const rewrite = await published({ replacesWidgetId: old.id });
    const retry = await call('POST', `/api/widgets/${rewrite.id}/finalize`, {});
    expect(retry.status).toBe(200);
    expect((retry.body as any).didFinalize).toBe(false);
    expect((retry.body as any).replaced).toEqual({
      widgetId: old.id,
      attachmentMessageId: `msg-${old.publicationId}`,
      sessionId: 'sess-a',
    });
  });

  test('a chain of rewrites sends the first link to the newest one', async () => {
    const first = await published();
    const second = await published({ replacesWidgetId: first.id });
    const third = await published({ replacesWidgetId: second.id });
    expect((await call('GET', `/widget/${first.id}`)).headers?.Location).toBe(third.id);
  });

  test('only one rewrite of a widget can be published', async () => {
    const old = await published();
    const a = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>a</p>', replacesWidgetId: old.id });
    const b = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>b</p>', replacesWidgetId: old.id });
    expect((await call('POST', `/api/widgets/${(a.body as any).id}/finalize`, {})).status).toBe(200);
    const late = await call('POST', `/api/widgets/${(b.body as any).id}/finalize`, {});
    expect(late.status).toBe(409);
    expect((late.body as any).error.code).toBe('REPLACED_UNAVAILABLE');
    expect(getWidget(ctx.db, old.id)?.replacedByWidgetId).toBe((a.body as any).id);
    const again = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>c</p>', replacesWidgetId: old.id });
    expect(again.status).toBe(409);
    expect((again.body as any).error.code).toBe('REPLACEMENT_INVALID');
  });

  test('only a live published widget of the same group can be replaced', async () => {
    const draft = createWidget(ctx.db, { agentGroupId: 'g', html: '<p>draft</p>' });
    const other = createWidget(ctx.db, { agentGroupId: 'other', html: '<p>other</p>' });
    publishWidget(ctx.db, other.id);
    const gone = createWidget(ctx.db, { agentGroupId: 'g', html: '<p>gone</p>' });
    publishWidget(ctx.db, gone.id);
    softDeleteWidget(ctx.db, gone.id);
    for (const target of [draft.id, other.id, gone.id, 'widget_' + '0'.repeat(32)]) {
      const r = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>z</p>', replacesWidgetId: target });
      expect(r.status).toBe(409);
      expect((r.body as any).error.code).toBe('REPLACEMENT_INVALID');
    }
  });

  test('a rewrite without a new draw keeps the style set and ruled design case', async () => {
    const directionId = ruledTestDraw(ctx.db, 'g');
    const html = styledTestHtml('<p>first text</p>', { kind: 'infographic' });
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', html, directionId });
    const old = (c.body as any).id as string;
    await call('POST', `/api/widgets/${old}/finalize`, {});
    const r = await call('POST', '/api/widgets', {
      agentGroupId: 'g',
      html: styledTestHtml('<p>clearer text</p>', { kind: 'infographic' }),
      directionId: undefined,
      replacesWidgetId: old,
    });
    expect(r.status).toBe(201);
    const rewrite = getWidget(ctx.db, (r.body as any).id)!;
    expect(rewrite.style).toEqual(getWidget(ctx.db, old)!.style);
    expect(rewrite.designCase).toEqual(getWidget(ctx.db, old)!.designCase);
    expect(rewrite.replacesWidgetId).toBe(old);
  });

  test('an edit of a published widget is refused with the way to rewrite it', async () => {
    const old = await published();
    const r = await call('PATCH', `/api/widgets/${old.id}`, { html: '<p>edit</p>' });
    expect(r.status).toBe(409);
    expect((r.body as any).error.message).toMatch(/replacesWidgetId/);
  });
});

describe('withdrawing a published widget', () => {
  async function published(body: Record<string, unknown> = {}): Promise<{ id: string; publicationId: string }> {
    const c = await call('POST', '/api/widgets', { agentGroupId: 'g', html: '<p>text</p>', ...body });
    const id = (c.body as any).id as string;
    const p = await call('POST', `/api/widgets/${id}/finalize`, {});
    return { id, publicationId: (p.body as any).publication.id };
  }

  test('withdraws the whole rewrite chain and names every chat image', async () => {
    const first = await published({ sessionId: 'sess-a' });
    const second = await published({ sessionId: 'sess-b', replacesWidgetId: first.id });
    const r = await call('POST', `/api/widgets/${first.id}/withdraw`, { agentGroupId: 'g' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      widgetIds: [second.id, first.id],
      title: null,
      alreadyWithdrawn: false,
      images: [
        { widgetId: second.id, attachmentMessageId: `msg-${second.publicationId}`, sessionId: 'sess-b' },
        { widgetId: first.id, attachmentMessageId: `msg-${first.publicationId}`, sessionId: 'sess-a' },
      ],
    });
    expect((await call('GET', `/widget/${second.id}`)).status).toBe(410);
    expect((await call('GET', `/widget/${first.id}`)).status).toBe(410);
    expect(listWidgets(ctx.db).widgets).toEqual([]);
    expect(getWidget(ctx.db, second.id)?.html).toBe('');
  });

  test('a long rewrite chain is withdrawn whole, from any version', async () => {
    const ids = [(await published()).id];
    for (let i = 1; i < 40; i++) ids.push((await published({ replacesWidgetId: ids[i - 1] })).id);
    expect((await call('GET', `/widget/${ids[0]}`)).headers?.Location).toBe(ids[39]);
    const r = await call('POST', `/api/widgets/${ids[0]}/withdraw`, { agentGroupId: 'g' });
    expect((r.body as any).widgetIds).toHaveLength(40);
    expect(ids.filter((id) => getWidget(ctx.db, id)?.status !== 'deleted')).toEqual([]);
    expect(listWidgets(ctx.db).widgets).toEqual([]);
  });

  test('a repeated withdraw answers the same images without changing anything', async () => {
    const one = await published({ sessionId: 'sess-a' });
    await call('POST', `/api/widgets/${one.id}/withdraw`, { agentGroupId: 'g' });
    const again = await call('POST', `/api/widgets/${one.id}/withdraw`, { agentGroupId: 'g' });
    expect(again.status).toBe(200);
    expect((again.body as any).alreadyWithdrawn).toBe(true);
    expect((again.body as any).images).toEqual([
      { widgetId: one.id, attachmentMessageId: `msg-${one.publicationId}`, sessionId: 'sess-a' },
    ]);
  });

  test('drafts and widgets of another group are not withdrawn', async () => {
    const draft = createWidget(ctx.db, { agentGroupId: 'g', html: '<p>draft</p>' });
    const draftResult = await call('POST', `/api/widgets/${draft.id}/withdraw`, { agentGroupId: 'g' });
    expect(draftResult.status).toBe(409);
    expect((draftResult.body as any).error.code).toBe('NOT_PUBLISHED');
    const other = await published({ agentGroupId: 'other' });
    expect((await call('POST', `/api/widgets/${other.id}/withdraw`, { agentGroupId: 'g' })).status).toBe(404);
    expect(getWidget(ctx.db, other.id)?.status).toBe('published');
    expect((await call('POST', `/api/widgets/${other.id}/withdraw`, {})).status).toBe(400);
  });
});
