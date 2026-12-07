import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { startWidgetServer, type WidgetServer } from './http-server.js';
import { migratedCentralDbImage } from '../../shared/db/__tests__/migrated-test-db.js';

let db: BetterSqlite3.Database;
let server: WidgetServer;

const chartHtml = (html: string) =>
  `<div data-nanoclaw-contract="1" data-nanoclaw-kind="chart" data-nanoclaw-style="data-chart" style="display:contents">${html}</div>`;

beforeEach(async () => {
  db = new BetterSqlite3(migratedCentralDbImage());
  server = await startWidgetServer({
    host: '127.0.0.1',
    port: 0,
    db,
    dashboardSecret: 'secret123',
    disableVisualReviewForTests: true,
  });
});
afterEach(async () => {
  await server.close();
  db.close();
});

describe('startWidgetServer', () => {
  test('returns a url + close', () => {
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(typeof server.close).toBe('function');
  });
  test('serves pinned screenshot-critical JavaScript locally', async () => {
    const morphdom = await fetch(`${server.url}/assets/morphdom/morphdom-umd.min.js`);
    expect(morphdom.status).toBe(200);
    expect(morphdom.headers.get('content-type')).toContain('text/javascript');
    expect(morphdom.headers.get('cache-control')).toContain('immutable');
    expect((await morphdom.text()).length).toBeGreaterThan(1_000);

    const mathjax = await fetch(`${server.url}/assets/mathjax/tex-svg.js`);
    expect(mathjax.status).toBe(200);
    expect(Number(mathjax.headers.get('content-length'))).toBeGreaterThan(1_000_000);
    expect((await mathjax.text()).length).toBeGreaterThan(1_000_000);

    const extension = await fetch(`${server.url}/assets/mathjax/input/tex/extensions/unicode.js`);
    expect(extension.status).toBe(200);
    expect(extension.headers.get('content-type')).toContain('text/javascript');
    expect((await extension.text()).length).toBeGreaterThan(100);

    const font = await fetch(`${server.url}/assets/mathjax-fonts/mathjax-newcm-font/svg/dynamic/fraktur.js`);
    expect(font.status).toBe(200);
    expect((await font.text()).length).toBeGreaterThan(100);
  });
  test('end-to-end POST then GET render page', async () => {
    const post = await fetch(`${server.url}/api/widgets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentGroupId: 'g', title: 'Hi', html: chartHtml('<h1>x</h1>') }),
    });
    expect(post.status).toBe(201);
    const j = (await post.json()) as any;
    const page = await fetch(`${server.url}/widget/${j.id}`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toMatch(/text\/html/);
    const text = await page.text();
    expect(text).toContain(j.id);
  });
  test('rejects body > 1 MiB', async () => {
    const big = 'x'.repeat(1_100_000);
    const r = await fetch(`${server.url}/api/widgets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentGroupId: 'g', html: big }),
    });
    expect(r.status).toBe(413);
  });
  test('400 on invalid JSON body', async () => {
    const r = await fetch(`${server.url}/api/widgets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });
    expect(r.status).toBe(400);
  });

  test('propagates close failures so the host cannot report a clean shutdown', async () => {
    const closeDb = new BetterSqlite3(migratedCentralDbImage());
    const shutdownError = new Error('rasterizer close failed');
    const shutdown = vi.fn(() => Promise.reject(shutdownError));
    const closeServer = await startWidgetServer({
      host: '127.0.0.1',
      port: 0,
      db: closeDb,
      dashboardSecret: 'secret123',
      disableVisualReviewForTests: true,
      rasterizer: {
        rasterize: async () => Buffer.from('unused'),
        shutdown,
      },
    });

    await expect(closeServer.close()).rejects.toMatchObject({ errors: [shutdownError] });
    expect(shutdown).toHaveBeenCalledOnce();
    closeDb.close();
  });

  test('releases partial resources when the listen port is already occupied', async () => {
    const conflictDb = new BetterSqlite3(migratedCentralDbImage());
    const shutdown = vi.fn(async () => undefined);
    const occupiedPort = Number(new URL(server.url).port);

    await expect(
      startWidgetServer({
        host: '127.0.0.1',
        port: occupiedPort,
        db: conflictDb,
        dashboardSecret: 'secret123',
        disableVisualReviewForTests: true,
        rasterizer: {
          rasterize: async () => Buffer.from('unused'),
          shutdown,
        },
      }),
    ).rejects.toMatchObject({ code: 'EADDRINUSE' });
    expect(shutdown).toHaveBeenCalledOnce();
    conflictDb.close();
  });
});

describe('routeWidgetPrompt callback wiring', () => {
  let promptDb: BetterSqlite3.Database;
  let promptServer: WidgetServer;
  let routePromptCalls: any[];

  beforeEach(async () => {
    routePromptCalls = [];
    promptDb = new BetterSqlite3(migratedCentralDbImage());
    promptServer = await startWidgetServer({
      host: '127.0.0.1',
      port: 0,
      db: promptDb,
      dashboardSecret: 'secret123',
      disableVisualReviewForTests: true,
      routeWidgetPrompt: async (input) => {
        routePromptCalls.push(input);
        return true;
      },
    });
  });
  afterEach(async () => {
    await promptServer.close();
    promptDb.close();
  });

  test('routes calls through provided callback', async () => {
    const create = await fetch(`${promptServer.url}/api/widgets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentGroupId: 'g', sessionId: 'sess_x', html: chartHtml('<p>prompt</p>') }),
    });
    const { id } = (await create.json()) as any;
    const r = await fetch(`${promptServer.url}/api/widgets/${id}/send-prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    });
    expect(r.status).toBe(202);
    expect(routePromptCalls.length).toBe(1);
    expect(routePromptCalls[0].sessionId).toBe('sess_x');
    expect(routePromptCalls[0].text).toBe('hello');
  });
});

describe('PNG response is raw bytes, not JSON-stringified Buffer', () => {
  let pngDb: BetterSqlite3.Database;
  let pngServer: WidgetServer;
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  beforeEach(async () => {
    pngDb = new BetterSqlite3(migratedCentralDbImage());
    pngServer = await startWidgetServer({
      host: '127.0.0.1',
      port: 0,
      db: pngDb,
      dashboardSecret: 'secret123',
      disableVisualReviewForTests: true,
      rasterizer: {
        rasterize: async () => Buffer.concat([pngMagic, Buffer.from('rest-of-png-bytes')]),
        shutdown: async () => {},
      },
    });
  });
  afterEach(async () => {
    await pngServer.close();
    pngDb.close();
  });

  test('GET /api/widgets/:id.png returns raw PNG bytes with content-type image/png', async () => {
    const create = await fetch(`${pngServer.url}/api/widgets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentGroupId: 'g', html: chartHtml('<h1>hi</h1>') }),
    });
    const { id } = (await create.json()) as { id: string };
    await fetch(`${pngServer.url}/api/widgets/${id}/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const r = await fetch(`${pngServer.url}/api/widgets/${id}.png`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('image/png');
    const bytes = Buffer.from(await r.arrayBuffer());
    expect(bytes.subarray(0, 8).equals(pngMagic)).toBe(true);
  });
});

describe('close() with an open SSE state-stream connection', () => {
  let sseDb: BetterSqlite3.Database;
  let sseServer: WidgetServer;

  beforeEach(async () => {
    sseDb = new BetterSqlite3(migratedCentralDbImage());
    sseServer = await startWidgetServer({
      host: '127.0.0.1',
      port: 0,
      db: sseDb,
      dashboardSecret: 'secret123',
      disableVisualReviewForTests: true,
    });
  });
  afterEach(async () => {
    sseDb.close();
  });

  test('close() resolves quickly instead of hanging on the open stream', async () => {
    const create = await fetch(`${sseServer.url}/api/widgets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentGroupId: 'g', html: chartHtml('<h1>x</h1>') }),
    });
    const { id } = (await create.json()) as { id: string };

    const stream = await fetch(`${sseServer.url}/api/widgets/${id}/state-stream`);
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    const reader = stream.body!.getReader();
    await reader.read();

    const startedAt = Date.now();
    await sseServer.close();
    expect(Date.now() - startedAt).toBeLessThan(2_000);

    await reader.cancel().catch(() => {});
  });
});

describe('stale-draft sweep on startup', () => {
  test('maintenance tombstones an over-TTL streaming draft and signals onWidgetsChanged', async () => {
    const sweepDb = new BetterSqlite3(migratedCentralDbImage());
    sweepDb
      .prepare(
        `INSERT INTO widgets (id, created_by_agent_group, created_at, title, html, status)
         VALUES ('widget_${'a'.repeat(32)}', 'g', ?, 'abandoned', '<p>x</p>', 'draft')`,
      )
      .run(Date.now() - 25 * 60 * 60 * 1000);
    let changed = 0;

    const sweepServer = await startWidgetServer({
      host: '127.0.0.1',
      port: 0,
      db: sweepDb,
      dashboardSecret: 'secret123',
      disableVisualReviewForTests: true,
      onWidgetsChanged: () => {
        changed += 1;
      },
    });
    try {
      await sweepServer.maintain();
      const row = sweepDb
        .prepare('SELECT status, deleted_at, html FROM widgets WHERE id=?')
        .get(`widget_${'a'.repeat(32)}`) as { status: string; deleted_at: number | null; html: string };
      expect(row.status).toBe('deleted');
      expect(row.deleted_at).toBeGreaterThan(0);
      expect(row.html).toBe('');
      expect(changed).toBe(1);
    } finally {
      await sweepServer.close();
      sweepDb.close();
    }
  });
});
