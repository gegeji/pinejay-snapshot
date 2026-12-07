import * as courses from '../../extensions/learning/course-read.js';
import { courseBoardRoute } from '../../extensions/learning/course-board-route.js';
import { createDevelopmentBoardRoute } from '../../extensions/development/board-route.js';
import { chronicleReadBoardRoute } from '../../extensions/chronicle/panel/read-routes.js';
import { productFailure } from '../../shared/i18n/product-errors.js';
import fs from 'fs';
import http from 'http';
import zlib from 'zlib';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { chronicleConversationBoardRoute } from '../../extensions/chronicle/panel/conversation-routes.js';
import { startRuntimeBoardServer, type RuntimeBoardServer } from './server.js';
import { closeDb, getDb } from '../../shared/db/connection.js';
import { resetSnapshotCacheForTests } from './snapshot-cache.js';
import { realtimeHub } from './realtime-hub.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import type { RuntimeBoardSnapshotV2 } from './types-v2.js';
import * as developmentStore from '../../extensions/development/store.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';
import { createAgentGroup } from '../../shared/db/agent-groups.js';
import { createSession } from '../../shared/db/sessions.js';
import { getCurrentGroupConfigRevisionId } from '../../shared/groups-host/config-revisions.js';
import { primaryRoute, seedGroupConfig } from '../../shared/groups-host/group-config-test-support.js';

const servers: RuntimeBoardServer[] = [];

const LOOPBACK_TOKEN = 'test-loopback-token';
const prevLoopbackToken = process.env.NANOCLAW_RUNTIME_BOARD_LOOPBACK_TOKEN;
beforeAll(() => {
  process.env.NANOCLAW_RUNTIME_BOARD_LOOPBACK_TOKEN = LOOPBACK_TOKEN;
});
afterAll(() => {
  if (prevLoopbackToken === undefined) delete process.env.NANOCLAW_RUNTIME_BOARD_LOOPBACK_TOKEN;
  else process.env.NANOCLAW_RUNTIME_BOARD_LOOPBACK_TOKEN = prevLoopbackToken;
});

function api(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    ...init,
    headers: { ...(init.headers as Record<string, string> | undefined), 'x-nanoclaw-loopback-token': LOOPBACK_TOKEN },
  });
}

beforeEach(() => {
  initMigratedTestDb();
  resetSnapshotCacheForTests();
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  resetSnapshotCacheForTests();
  closeDb();
});

describe('runtime board server', () => {
  it('protects development reads and returns item reports or 404', async () => {
    const close = vi.fn();
    const item = { id: 'DEV-1', title: '消息接收重试', status: 'ready', sources: ['docs/design.md'] };
    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'development-source-api-'));
    fs.mkdirSync(path.join(sourceRoot, 'docs'));
    fs.writeFileSync(path.join(sourceRoot, 'docs/design.md'), '# Design');
    const root = vi.spyOn(developmentStore, 'developmentRoot').mockReturnValue(sourceRoot);
    const detail = { item, executions: [{ id: 'e1', report: { summary: '独立验证通过' } }] };
    const groups = { mainlines: [], modules: [], total: 0 };
    const open = vi.spyOn(developmentStore, 'openWorkStore').mockReturnValue({
      listAsync: async () => [item],
      executionsAsync: async () => detail.executions,
      getAsync: async (id: string) => {
        if (id !== item.id) throw new Error(`Unknown work item: ${id}`);
        return detail;
      },
      groupsAsync: async () => groups,
      close,
    } as unknown as developmentStore.WorkStore);
    const storePath = vi.spyOn(developmentStore, 'workStorePath').mockReturnValue(import.meta.filename);
    const board = await startRuntimeBoardServer({
      host: '127.0.0.1',
      port: 0,
      webDistDir: os.tmpdir(),
      extensionRoutes: [createDevelopmentBoardRoute({ accessToken: () => null })],
    });
    servers.push(board);
    try {
      const denied = await fetch(`${board.url}/api/runtime-board/development`);
      expect(denied.status).toBe(403);
      expect(open).not.toHaveBeenCalled();
      const list = await api(`${board.url}/api/runtime-board/development`);
      expect(list.status).toBe(200);
      const listed = (await list.json()) as Record<string, unknown>[];
      expect(listed).toEqual([{ id: item.id, title: item.title, status: 'ready', stage: 'todo' }]);
      expect(listed[0]).not.toHaveProperty('executions');
      expect(listed[0]).not.toHaveProperty('sources');
      expect(open).toHaveBeenCalledWith(process.cwd(), { accessToken: null, readonly: true });
      expect(await (await api(`${board.url}/api/runtime-board/development/DEV-1`)).json()).toEqual({
        ...detail,
        stage: { stage: 'todo', flags: [], sentBack: 0 },
      });
      const missing = await api(`${board.url}/api/runtime-board/development/missing`);
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({
        error: 'development item not found',
        errorCode: 'development_item_not_found',
      });
      expect(close).toHaveBeenCalledTimes(3);
      expect((await fetch(`${board.url}/api/runtime-board/development/groups`)).status).toBe(403);
      const layered = await api(`${board.url}/api/runtime-board/development/groups`);
      expect(layered.status).toBe(200);
      expect(await layered.json()).toEqual(groups);
      expect(close).toHaveBeenCalledTimes(4);
      const source = await api(`${board.url}/api/runtime-board/development/DEV-1/sources/0`);
      expect(source.status).toBe(200);
      expect(await source.json()).toEqual({ sourcePath: 'docs/design.md', markdown: '# Design' });
      const missingSource = await api(`${board.url}/api/runtime-board/development/DEV-1/sources/1`);
      expect(missingSource.status).toBe(404);
      expect(await missingSource.json()).toMatchObject({
        error: 'development source not found',
        errorCode: 'development_source_not_found',
      });
      expect((await fetch(`${board.url}/api/runtime-board/development/DEV-1/sources/0`)).status).toBe(403);
      realtimeHub.publish({ topic: 'board', type: 'development-approvals-dirty', payload: null });
      open.mockImplementation(() => {
        throw new Error('synthetic store read failure');
      });
      for (const [path, code] of [
        ['/development', 'development_list_read_failed'],
        ['/development/groups', 'development_list_read_failed'],
        ['/development/DEV-1', 'development_item_read_failed'],
        ['/development/DEV-1/sources/0', 'development_source_read_failed'],
      ]) {
        const failure = await api(`${board.url}/api/runtime-board${path}`);
        expect(failure.status).toBe(500);
        expect(await failure.json()).toMatchObject({ error: 'synthetic store read failure', errorCode: code });
      }
    } finally {
      open.mockRestore();
      storePath.mockRestore();
      root.mockRestore();
      fs.rmSync(sourceRoot, { recursive: true, force: true });
    }
  });
  it('serves read-only snapshot JSON with a validator and revalidation required', async () => {
    const webDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-runtime-web-'));
    fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><title>Runtime Board</title>');
    const board = await startRuntimeBoardServer({
      host: '127.0.0.1',
      port: 0,
      webDistDir,
    });
    servers.push(board);

    const res = await api(`${board.url}/api/runtime-board/snapshot`);
    const body = (await res.json()) as RuntimeBoardSnapshotV2;

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('etag')).toMatch(/^"[0-9a-f]{32}"$/);
    expect(body.schemaVersion).toBe(2);
    expect(body.summary.sessions.total).toBe(0);
  });

  it('serves the shell snapshot view and gzips JSON for clients that accept it', async () => {
    const webDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-runtime-web-'));
    fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><title>Runtime Board</title>');
    const board = await startRuntimeBoardServer({ host: '127.0.0.1', port: 0, webDistDir });
    servers.push(board);

    const shell = (await (await api(`${board.url}/api/runtime-board/snapshot?view=shell`)).json()) as Record<
      string,
      unknown
    >;
    expect(shell).toMatchObject({ schemaVersion: 2, view: 'shell', taskLabels: {} });
    expect(shell).not.toHaveProperty('events');

    for (let index = 0; index < 20; index += 1) {
      recordRuntimeEvent({
        severity: 'info',
        summary: `synthetic compression check ${index}`,
        detail: {
          kind: 'observability.accept-probe-succeeded',
          portName: 'runtime-board',
          port: 3000 + index,
          elapsedMs: 1,
        },
      });
    }
    const raw = await new Promise<{ headers: import('http').IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      const url = new URL(`${board.url}/api/runtime-board/events?limit=20`);
      const req = http.get(
        url,
        { headers: { 'x-nanoclaw-loopback-token': LOOPBACK_TOKEN, 'accept-encoding': 'gzip' } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
        },
      );
      req.on('error', reject);
    });
    expect(raw.headers['content-encoding']).toBe('gzip');
    expect(raw.headers.vary).toContain('Accept-Encoding');
    expect(JSON.parse(zlib.gunzipSync(raw.body).toString('utf8')).events).toHaveLength(20);
  });

  it('answers a snapshot read that holds the current ETag with 304 and no body, per view', async () => {
    const webDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-runtime-web-'));
    fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><title>Runtime Board</title>');
    const board = await startRuntimeBoardServer({ host: '127.0.0.1', port: 0, webDistDir });
    servers.push(board);
    const get = (query: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; headers: import('http').IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        const req = http.get(
          new URL(`${board.url}/api/runtime-board/snapshot${query}`),
          { headers: { 'x-nanoclaw-loopback-token': LOOPBACK_TOKEN, ...headers } },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () =>
              resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
            );
          },
        );
        req.on('error', reject);
      });

    for (let index = 0; index < 20; index += 1) {
      recordRuntimeEvent({
        severity: 'info',
        summary: `synthetic snapshot etag check ${index}`,
        detail: {
          kind: 'observability.accept-probe-succeeded',
          portName: 'runtime-board',
          port: 3000 + index,
          elapsedMs: 1,
        },
      });
    }
    resetSnapshotCacheForTests();
    for (const query of ['', '?view=shell']) {
      const plain = await get(query);
      const etag = String(plain.headers.etag);
      expect(plain.status).toBe(200);
      expect(plain.headers['cache-control']).toBe('no-cache');
      expect(etag).toMatch(/^"[0-9a-f]{32}"$/);

      const same = await get(query, { 'if-none-match': etag });
      expect(same.status).toBe(304);
      expect(same.body.length).toBe(0);
      expect(same.headers['content-encoding']).toBeUndefined();
      expect(same.headers.etag).toBe(etag);
      expect(same.headers['cache-control']).toBe('no-cache');
      expect(same.headers['server-timing']).toBeDefined();

      expect((await get(query, { 'if-none-match': `"other", W/${etag}` })).status).toBe(304);
      expect((await get(query, { 'if-none-match': '*' })).status).toBe(304);
      expect((await get(query, { 'if-none-match': '"other"' })).status).toBe(200);

      if (query !== '') continue;
      const gzipped = await get(query, { 'accept-encoding': 'gzip' });
      expect(gzipped.status).toBe(200);
      expect(gzipped.headers['content-encoding']).toBe('gzip');
      expect(gzipped.headers.etag).toBe(`W/${etag}`);
      expect(zlib.gunzipSync(gzipped.body).toString('utf8')).toBe(plain.body.toString('utf8'));
      const revalidated = await get(query, {
        'accept-encoding': 'gzip',
        'if-none-match': String(gzipped.headers.etag),
      });
      expect(revalidated.status).toBe(304);
      expect(revalidated.body.length).toBe(0);
      expect(revalidated.headers['content-encoding']).toBeUndefined();
      expect(revalidated.headers.etag).toBe(gzipped.headers.etag);
      const refused = await get(query, { 'accept-encoding': 'identity' });
      expect(refused.headers.etag).toBe(etag);
      expect((await get(query, { 'accept-encoding': 'identity', 'if-none-match': etag })).headers.etag).toBe(etag);
    }
    expect((await get('')).headers.etag).not.toBe((await get('?view=shell')).headers.etag);
  });

  it('serves the Vite app under /runtime/', async () => {
    const webDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-runtime-web-'));
    fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><title>Runtime Board</title>');
    const board = await startRuntimeBoardServer({
      host: '127.0.0.1',
      port: 0,
      webDistDir,
    });
    servers.push(board);

    const res = await fetch(`${board.url}/runtime/`);
    const text = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(text).toContain('Runtime Board');
  });

  it('redirects bare chronicle deep-links to the /runtime SPA mount', async () => {
    const webDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-runtime-web-'));
    fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><title>Runtime Board</title>');
    const board = await startRuntimeBoardServer({
      host: '127.0.0.1',
      port: 0,
      webDistDir,
    });
    servers.push(board);

    const res = await fetch(`${board.url}/chronicle/auditor-run/1?from=digest`, { redirect: 'manual' });

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/runtime/chronicle/auditor-run/1?from=digest');
  });

  it('returns 404 for unknown runtime-board API routes', async () => {
    const webDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-runtime-web-'));
    fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><title>Runtime Board</title>');
    const board = await startRuntimeBoardServer({
      host: '127.0.0.1',
      port: 0,
      webDistDir,
    });
    servers.push(board);

    const res = await api(`${board.url}/api/runtime-board/unknown`);

    expect(res.status).toBe(404);
  });

  it('serves /api/chronicle/entities via the injected reader', async () => {
    const reader = vi.fn().mockReturnValue({
      ok: true,
      payload: { columns: ['id', 'display_name'], rows: [{ id: 1, display_name: '阿明' }] },
      durationMs: 1,
    });
    const board = await startRuntimeBoardServer({
      host: '127.0.0.1',
      port: 0,
      webDistDir: '/tmp/nonexistent-chronicle-test',
      extensionRoutes: [chronicleReadBoardRoute(reader)],
    });
    try {
      const res = await api(`${board.url}/api/chronicle/entities?type=person`);
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; payload: { rows: unknown[] } };
      expect(json.payload.rows).toEqual([{ id: 1, display_name: '阿明' }]);
      expect(reader).toHaveBeenCalledWith({ op: 'list-entities', argv: ['--type', 'person'] });
    } finally {
      await board.close();
    }
  });

  it('serves chronicle conversation routes when the extension route is provided', async () => {
    const submit = vi.fn(async () => undefined);
    const server = await startRuntimeBoardServer({
      host: '127.0.0.1',
      port: 0,
      webDistDir: '/tmp/nonexistent-chronicle-web',
      extensionRoutes: [
        chronicleConversationBoardRoute({
          listConversations: () => [],
          createConversation: vi.fn(),
          touchConversation: vi.fn(),
          reconstructConversation: () => [],
          submitWebMessage: submit,
          registerStream: vi.fn(),
          newThreadId: () => 'conv-x',
          now: () => '2026-05-30T10:00:00.000Z',
        }),
      ],
    });
    try {
      const created = await api(`${server.url}/api/chronicle/conversations`, { method: 'POST', body: '{}' });
      expect(created.status).toBe(201);
      expect(await created.json()).toEqual({ threadId: 'conv-x' });

      const sent = await api(`${server.url}/api/chronicle/conversations/conv-x/messages`, {
        method: 'POST',
        body: JSON.stringify({ text: '你好' }),
      });
      expect(sent.status).toBe(202);
      expect(submit).toHaveBeenCalledWith('conv-x', '你好');
    } finally {
      await server.close();
    }
  });

  it('rejects traversal and malformed runtime asset paths', async () => {
    const webDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-runtime-web-'));
    fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><title>Runtime Board</title>');
    const board = await startRuntimeBoardServer({
      host: '127.0.0.1',
      port: 0,
      webDistDir,
    });
    servers.push(board);

    const traversal = await fetch(`${board.url}/runtime/%2e%2e/package.json`);
    const malformed = await fetch(`${board.url}/runtime/%E0%A4%A`);

    expect(traversal.status).toBe(404);
    expect(malformed.status).toBe(404);
  });
});

it('adds session read failures to HTTP responses while retaining status and legacy diagnostic', async () => {
  const board = await startRuntimeBoardServer({ host: '127.0.0.1', port: 0, webDistDir: os.tmpdir() });
  servers.push(board);
  const bad = await api(`${board.url}/api/runtime-board/sessions/synthetic/conversation?limit=nope`);
  expect(bad.status).toBe(400);
  expect(await bad.json()).toMatchObject({
    errorCode: 'session_query_invalid',
    errorMessage: { key: 'productError.sessionQueryInvalid', params: {} },
  });
  getDb().exec('DROP TABLE sessions');
  for (const [suffix, code] of [
    ['', 'session_read_failed'],
    ['/conversation', 'session_conversation_read_failed'],
    ['/transcript', 'session_trace_read_failed'],
    ['/logs', 'session_logs_read_failed'],
  ]) {
    const res = await api(`${board.url}/api/runtime-board/sessions/synthetic${suffix}`);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({
      error: expect.stringContaining('sessions'),
      errorCode: code,
      errorMessage: { params: {} },
    });
  }
});

it('preserves course and handbook HTTP status with product error references', async () => {
  const board = await startRuntimeBoardServer({
    host: '127.0.0.1',
    port: 0,
    webDistDir: os.tmpdir(),
    extensionRoutes: [courseBoardRoute],
  });
  servers.push(board);
  const detail = vi.spyOn(courses, 'queryCourseDetail').mockReturnValue(null);
  const list = vi.spyOn(courses, 'queryCourseList').mockImplementation(() => {
    throw new Error('synthetic read diagnostic');
  });
  try {
    const missing = await api(board.url + '/api/runtime-board/courses/missing');
    expect(missing.status).toBe(404);
    const missingFailure = productFailure('course_not_found', {});
    expect(await missing.json()).toMatchObject({
      errorCode: missingFailure.code,
      errorMessage: missingFailure.message,
    });
    const failed = await api(board.url + '/api/runtime-board/courses');
    expect(failed.status).toBe(500);
    expect(await failed.json()).toMatchObject({
      error: 'synthetic read diagnostic',
      errorCode: 'course_read_failed',
      errorMessage: productFailure('course_read_failed', {}).message,
    });
    const handbook = await api(board.url + '/api/runtime-board/handbook/documents/system/does-not-exist');
    expect(handbook.status).toBe(404);
    expect(await handbook.json()).toMatchObject({
      errorCode: 'handbook_not_found',
      errorMessage: productFailure('handbook_not_found', {}).message,
    });
  } finally {
    detail.mockRestore();
    list.mockRestore();
  }
});

describe('route configuration that no longer parses', () => {
  function makeGroup(id: string, name: string): void {
    createAgentGroup({ id, name, folder: id, created_at: '2026-07-01T00:00:00.000Z' });
  }

  function storeRoutesUnchecked(agentGroupId: string, runtimeRoutes: unknown): void {
    const revisionId = getCurrentGroupConfigRevisionId(agentGroupId);
    const row = getDb().prepare('SELECT config_json FROM group_config_revisions WHERE id = ?').get(revisionId) as {
      config_json: string;
    };
    const config = { ...(JSON.parse(row.config_json) as Record<string, unknown>), runtimeRoutes };
    getDb()
      .prepare('UPDATE group_config_revisions SET config_json = ? WHERE id = ?')
      .run(JSON.stringify(config), revisionId);
  }

  it('lists every group and marks only the one whose routes are invalid', async () => {
    makeGroup('g-good', 'Alpha');
    makeGroup('g-bad', 'Beta');
    seedGroupConfig('g-good', { runtimeRoutes: primaryRoute('codex-oauth', 'gpt-5.5') });
    seedGroupConfig('g-bad', { runtimeRoutes: primaryRoute('codex-oauth', 'gpt-5.5') });
    storeRoutesUnchecked('g-bad', {
      defaultRoute: 'zenmux',
      routes: { zenmux: { channel: 'claude-api-key', model: 'claude-opus-4-8' } },
    });
    const board = await startRuntimeBoardServer({ host: '127.0.0.1', port: 0, webDistDir: os.tmpdir() });
    servers.push(board);

    const res = await api(`${board.url}/api/runtime-board/groups`);
    expect(res.status).toBe(200);
    const { groups } = (await res.json()) as {
      groups: Array<{ agentGroupId: string; modelRoutes: unknown[]; routeError: unknown }>;
    };
    expect(groups.map((g) => g.agentGroupId)).toEqual(['g-good', 'g-bad']);
    expect(groups[0]).toMatchObject({
      modelRoutes: [{ provider: 'codex', model: 'gpt-5.5' }],
      routeError: null,
    });
    expect(groups[1]).toMatchObject({
      modelRoutes: [],
      routeError: { reason: 'missing-api-outlet', routeId: 'zenmux' },
    });
  });

  it('opens a session whose pinned route was deleted and says which route is gone', async () => {
    makeGroup('g-pin', 'Gamma');
    seedGroupConfig('g-pin', { runtimeRoutes: primaryRoute('codex-oauth', 'gpt-5.5') });
    createSession({
      id: 's-pinned',
      agent_group_id: 'g-pin',
      messaging_group_id: null,
      thread_id: null,
      runtime_route_id: 'gone',
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: '2026-07-01T00:00:00.000Z',
    });
    const board = await startRuntimeBoardServer({ host: '127.0.0.1', port: 0, webDistDir: os.tmpdir() });
    servers.push(board);

    const res = await api(`${board.url}/api/runtime-board/sessions/s-pinned`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { session: Record<string, unknown> };
    expect(body.session).toMatchObject({
      id: 's-pinned',
      agentProvider: null,
      model: null,
      routeError: { reason: 'unknown-route', routeId: 'gone' },
    });
  });

  it('reports no route problem for a session on a valid route', async () => {
    makeGroup('g-ok', 'Delta');
    seedGroupConfig('g-ok', { runtimeRoutes: primaryRoute('claude-oauth', 'claude-opus-4-8') });
    createSession({
      id: 's-ok',
      agent_group_id: 'g-ok',
      messaging_group_id: null,
      thread_id: null,
      runtime_route_id: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: '2026-07-01T00:00:00.000Z',
    });
    const board = await startRuntimeBoardServer({ host: '127.0.0.1', port: 0, webDistDir: os.tmpdir() });
    servers.push(board);

    const body = (await (await api(`${board.url}/api/runtime-board/sessions/s-ok`)).json()) as {
      session: Record<string, unknown>;
    };
    expect(body.session).toMatchObject({ agentProvider: 'claude', model: 'claude-opus-4-8', routeError: null });
  });
});
