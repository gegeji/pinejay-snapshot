import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { startRuntimeBoardServer, type RuntimeBoardServer } from './server.js';
import { resolveLocalBrowserAuthMode } from './local-browser-auth.js';
import { closeDb } from '../../shared/db/connection.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';
import { resetSnapshotCacheForTests } from './snapshot-cache.js';
import type { BoardRoute, BoardRouteContext } from '../../shared/contracts/host-service.js';
import type { PanelApiIndexResponse } from '../../shared/contracts/shared/board-endpoints.js';
import type { RecordAuditEventInput } from '../../shared/db/audit-events.js';
import { DashboardAuthGateway } from '../../shared/dashboard-auth/gateway.js';
import type { PasskeyAuthenticator } from '../../shared/dashboard-auth/passkey.js';
import {
  createAgentCredentialVerifier,
  issueAgentCredential,
  revokeAgentCredential,
} from '../../shared/runtime-board/agent-credentials.js';

const TOKEN = 'fixed-loopback-token-value';
const PUBLIC_ORIGIN = 'https://nano.example.test';
const SNAPSHOT = '/api/runtime-board/snapshot';
const SESSION_PATH = '/api/agent-browser-session';

const servers: RuntimeBoardServer[] = [];
let dir: string;
let file: string;

beforeEach(() => {
  initMigratedTestDb();
  resetSnapshotCacheForTests();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-local-credentials-'));
  file = path.join(dir, 'runtime-board', 'agent-credentials.json');
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
  resetSnapshotCacheForTests();
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

function passkeys(): PasskeyAuthenticator {
  return { origin: PUBLIC_ORIGIN, hasPasskeys: () => true, list: () => [] } as unknown as PasskeyAuthenticator;
}

interface Board {
  server: RuntimeBoardServer;
  port: number;
  audits: RecordAuditEventInput[];
  contexts: BoardRouteContext[];
}

async function startBoard(
  options: { mode?: 'credentials' | 'legacy'; publicListener?: boolean } = { mode: 'credentials' },
): Promise<Board> {
  const webDistDir = fs.mkdtempSync(path.join(dir, 'web-'));
  fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><html><head></head><body>b</body></html>');
  fs.mkdirSync(path.join(webDistDir, 'assets'));
  fs.writeFileSync(path.join(webDistDir, 'assets', 'app.js'), 'console.log(1)');
  const audits: RecordAuditEventInput[] = [];
  const contexts: BoardRouteContext[] = [];
  const answer = (res: http.ServerResponse, body: string, type = 'application/json') => {
    res.writeHead(200, { 'content-type': type });
    res.end(body);
    return true;
  };
  const routes: BoardRoute[] = [
    {
      name: 'echo',
      pathPrefix: '/api/echo/',
      endpoints: [],
      handle: async (_m, _p, _req, res, context) => {
        contexts.push(context);
        return answer(res, '{}');
      },
    },
    {
      name: 'pictures',
      pathPrefix: '/api/pics/',
      endpoints: [],
      tokenExempt: (method) => method === 'GET',
      handle: async (_m, _p, _req, res) => answer(res, 'picture', 'text/plain'),
      upgrade: (_req, socket) => socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n'),
    },
    {
      name: 'page',
      pathPrefix: '/widget/',
      endpoints: [],
      handle: async (_m, _p, _req, res, context) =>
        answer(res, `<html>token=${String(context.loopbackToken)}</html>`, 'text/html'),
    },
    {
      name: 'fonts',
      pathPrefix: '/assets/fonts/',
      endpoints: [{ method: 'GET', path: '/assets/fonts/*', access: 'read', purpose: 'Fonts.' }],
      publicExempt: (method) => method === 'GET',
      handle: async (_m, _p, _req, res) => answer(res, 'font', 'font/woff2'),
    },
    {
      name: 'ingest',
      pathPrefix: '/api/ingest/',
      endpoints: [],
      machineToken: { prefix: 'mt_', allows: (method) => method === 'POST' },
      handle: async (_m, _p, _req, res) => answer(res, '{}'),
    },
  ];
  const publicListener = options.publicListener
    ? {
        origin: new URL(PUBLIC_ORIGIN),
        port: 0,
        gateway: new DashboardAuthGateway({
          secret: crypto.randomBytes(32),
          isConfigured: () => true,
          recordAudit: () => {},
        }),
        passkeys: passkeys(),
      }
    : undefined;
  const server = await startRuntimeBoardServer({
    host: '127.0.0.1',
    port: 0,
    webDistDir,
    loopbackToken: TOKEN,
    ...(options.mode ? { localBrowserAuth: options.mode } : {}),
    extensionRoutes: routes,
    publicListener,
    agentCredentials: {
      enabled: true,
      verify: createAgentCredentialVerifier(file),
      recordAudit: (row) => audits.push(row),
    },
  });
  servers.push(server);
  return { server, port: Number(new URL(server.url).port), audits, contexts };
}

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(opts: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        path: opts.path,
        method: opts.method ?? 'GET',
        headers: { host: `127.0.0.1:${opts.port}`, ...opts.headers },
      },
      (res) => {
        if ((res.headers['content-type'] ?? '').includes('text/event-stream')) {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: '' });
          req.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    req.end(opts.method && opts.method !== 'GET' ? '{}' : undefined);
  });
}

function upgrade(port: number, pathname: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: pathname,
      headers: {
        host: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
        connection: 'Upgrade',
        upgrade: 'websocket',
        ...headers,
      },
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });
const issue = (name: string, scope: 'read' | 'write') => issueAgentCredential(file, { name, scope, createdBy: 'test' });
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('choosing the local browser mode', () => {
  it('defaults to credentials only with a public entrance and to legacy without one; an unknown value stops startup', () => {
    expect(resolveLocalBrowserAuthMode(undefined, true)).toBe('credentials');
    expect(resolveLocalBrowserAuthMode('', false)).toBe('legacy');
    expect(resolveLocalBrowserAuthMode('legacy', true)).toBe('legacy');
    expect(resolveLocalBrowserAuthMode(' credentials ', false)).toBe('credentials');
    expect(() => resolveLocalBrowserAuthMode('credential', true)).toThrow(/credentials or legacy/);
  });
});

describe('credentials-only local listener', () => {
  it('serves no page without a credential and puts the loopback token in none', async () => {
    const { port } = await startBoard();
    for (const pathname of ['/runtime/', '/runtime/sessions/s1', '/runtime/index.html', '/widget/w1']) {
      const res = await request({ port, path: pathname, headers: { 'x-nanoclaw-loopback-token': TOKEN } });
      expect({ pathname, status: res.status }).toEqual({ pathname, status: 401 });
      expect(res.headers['content-type']).toContain('text/plain');
      expect(res.body).not.toContain(TOKEN);
      expect(res.body).not.toContain('nanoclaw-loopback-token');
    }
    expect((await request({ port, path: '/runtime/assets/app.js' })).status).toBe(200);
    expect((await request({ port, path: '/assets/fonts/inter.woff2' })).status).toBe(200);
  });

  it('refuses the API, the event streams and header-less extension reads without a credential, the old token included', async () => {
    const { port } = await startBoard();
    const headers = { 'x-nanoclaw-loopback-token': TOKEN };
    for (const [method, pathname] of [
      ['GET', SNAPSHOT],
      ['GET', '/api/runtime-board/api-index'],
      ['GET', '/api/auth/session'],
      ['POST', '/api/echo/write'],
      ['GET', '/api/runtime-board/stream'],
      ['GET', '/api/runtime-board/sessions/s1/stream'],
      ['GET', '/api/chronicle/conversations/c1/stream'],
      ['GET', '/api/pics/p1/stream'],
      ['GET', '/api/pics/p1.png'],
    ] as const) {
      const res = await request({ port, path: pathname, method, headers });
      expect({ method, pathname, status: res.status, body: res.body }).toEqual({
        method,
        pathname,
        status: 401,
        body: '{"error":"local_credential_required"}',
      });
    }
    expect(await upgrade(port, '/api/pics/p1/socket')).toBe(401);
  });

  it('sends page requests to the same path on the public entrance, the default once one is configured', async () => {
    const { server, port } = await startBoard({ publicListener: true });
    expect(server.localBrowserAuth).toBe('credentials');
    const page = await request({ port, path: '/runtime/sessions?view=all' });
    expect(page.status).toBe(302);
    expect(page.headers.location).toBe(`${PUBLIC_ORIGIN}/runtime/sessions?view=all`);
    expect((await request({ port, path: '/widget/w1' })).headers.location).toBe(`${PUBLIC_ORIGIN}/widget/w1`);
    expect((await request({ port, path: SNAPSHOT })).status).toBe(401);
  });

  it('lets a read credential read pages that hold no token, and nothing on them lets it write', async () => {
    const { port, contexts } = await startBoard();
    const reader = issue('reader', 'read').secret;
    const page = await request({ port, path: '/runtime/', headers: bearer(reader) });
    expect(page.status).toBe(200);
    expect(page.body).not.toContain('nanoclaw-loopback-token');
    expect(page.body).not.toContain(TOKEN);
    expect((await request({ port, path: '/widget/w1', headers: bearer(reader) })).body).toBe('<html>token=null</html>');
    expect((await request({ port, path: '/api/echo/read', headers: bearer(reader) })).status).toBe(200);
    expect(contexts.at(-1)).toMatchObject({ listener: 'local', loopbackToken: null, actorId: 'agent:reader' });
    const session = await request({ port, path: '/api/auth/session', headers: bearer(reader) });
    expect(JSON.parse(session.body)).toMatchObject({ authenticated: true, username: 'agent:reader' });

    for (const headers of [bearer(reader), { ...bearer(reader), 'x-nanoclaw-loopback-token': TOKEN }]) {
      const write = await request({ port, path: '/api/echo/write', method: 'POST', headers });
      expect(write.status).toBe(403);
      expect(write.body).toContain('agent_credential_read_only');
    }
    expect((await request({ port, path: '/api/ingest/x', method: 'POST', headers: bearer('mt_abc') })).status).toBe(
      200,
    );
  });
});

describe('agent browser sessions', () => {
  const cookieOf = (reply: Reply) => String(reply.headers['set-cookie']?.[0] ?? '');

  it('exchanges a credential for an HttpOnly, SameSite=Strict cookie that reads with the same identity', async () => {
    const { port, audits } = await startBoard();
    const reader = issue('reader', 'read').secret;
    const exchange = await request({ port, path: SESSION_PATH, method: 'POST', headers: bearer(reader) });
    expect(exchange.status).toBe(200);
    const setCookie = cookieOf(exchange);
    expect(setCookie).toMatch(new RegExp(`^nanoclaw_agent_session_${port}=nbs_[A-Za-z0-9_-]{43}; `));
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Path=/');
    const value = setCookie.split(';')[0];
    expect(exchange.body).not.toContain(value.split('=')[1]);
    expect(JSON.parse(exchange.body)).toMatchObject({ actorId: 'agent:reader', scope: 'read' });

    const cookie = { cookie: value };
    expect((await request({ port, path: SNAPSHOT, headers: cookie })).status).toBe(200);
    const page = await request({ port, path: '/runtime/', headers: cookie });
    expect(page.status).toBe(200);
    expect(page.body).not.toContain(TOKEN);
    expect((await request({ port, path: '/api/runtime-board/stream', headers: cookie })).status).toBe(200);
    const write = await request({
      port,
      path: '/api/echo/write',
      method: 'POST',
      headers: { ...cookie, 'x-nanoclaw-panel-request': '1', origin: `http://127.0.0.1:${port}` },
    });
    expect(write.status).toBe(403);
    expect(write.body).toContain('agent_credential_read_only');
    await settled();
    expect(audits.map((row) => [row.actorId, row.summary, (row.metadata as { via?: string }).via])).toEqual([
      ['agent:reader', `POST ${SESSION_PATH} 200`, undefined],
      ['agent:reader', `GET ${SNAPSHOT} 200`, 'browser-session'],
      ['agent:reader', 'GET /runtime/ 200', 'browser-session'],
      ['agent:reader', 'GET /api/runtime-board/stream 200', 'browser-session'],
      ['agent:reader', 'POST /api/echo/write 403', 'browser-session'],
    ]);
  });

  it('answers 503 instead of hanging when the credential file breaks while a session is in use', async () => {
    const { port } = await startBoard();
    const reader = issue('reader', 'read').secret;
    const cookie = {
      cookie: cookieOf(await request({ port, path: SESSION_PATH, method: 'POST', headers: bearer(reader) })).split(
        ';',
      )[0],
    };
    expect((await request({ port, path: SNAPSHOT, headers: cookie })).status).toBe(200);

    fs.writeFileSync(file, '{ not json');
    const reply = await request({ port, path: SNAPSHOT, headers: cookie });

    expect(reply.status).toBe(503);
    expect(JSON.parse(reply.body)).toEqual({ error: 'agent_credentials_unavailable' });
  });

  it('refuses a cross-site write and person-only requests, and records writes under the agent', async () => {
    const { port, audits, contexts } = await startBoard();
    const writer = issue('writer', 'write').secret;
    const cookie = {
      cookie: cookieOf(await request({ port, path: SESSION_PATH, method: 'POST', headers: bearer(writer) })).split(
        ';',
      )[0],
    };
    const sameOrigin = { origin: `http://127.0.0.1:${port}` };
    const post = (headers: Record<string, string>, pathname = '/api/echo/write') =>
      request({ port, path: pathname, method: 'POST', headers: { ...cookie, ...headers } });
    expect((await post(sameOrigin)).body).toContain('cross_site_request_refused');
    expect((await post({ 'x-nanoclaw-panel-request': '1', origin: 'http://attacker.example' })).body).toContain(
      'cross_site_request_refused',
    );
    expect((await post({ 'x-nanoclaw-panel-request': '1', ...sameOrigin })).status).toBe(200);
    expect(contexts.at(-1)).toMatchObject({ actorId: 'agent:writer', bearer: true, loopbackToken: null });
    expect((await post({ 'x-nanoclaw-panel-request': '1', ...sameOrigin }, '/api/auth/logout')).body).toContain(
      'agent_credential_not_allowed',
    );
    expect((await request({ port, path: '/api/server-login', headers: cookie })).body).toContain(
      'agent_credential_not_allowed',
    );
    await settled();
    expect(audits.filter((row) => row.status === 'succeeded').map((row) => row.summary)).toEqual([
      `POST ${SESSION_PATH} 200`,
      'POST /api/echo/write 200',
    ]);
    expect(audits.every((row) => row.actorId === 'agent:writer')).toBe(true);
  });

  it('ends every session of a credential when it is revoked', async () => {
    const { port } = await startBoard();
    const issued = issue('reader', 'read');
    const exchange = await request({ port, path: SESSION_PATH, method: 'POST', headers: bearer(issued.secret) });
    const cookie = { cookie: cookieOf(exchange).split(';')[0] };
    expect((await request({ port, path: SNAPSHOT, headers: cookie })).status).toBe(200);
    revokeAgentCredential(file, issued.credential.id);
    const revoked = await request({ port, path: SNAPSHOT, headers: cookie });
    expect(revoked.status).toBe(401);
    expect(revoked.body).toContain('agent_credential_revoked');
    expect((await request({ port, path: SNAPSHOT, headers: cookie })).body).toBe(
      '{"error":"local_credential_required"}',
    );
    expect(
      (await request({ port, path: SESSION_PATH, method: 'POST', headers: bearer(issued.secret) })).body,
    ).toContain('agent_credential_revoked');
  });

  it('issues a session only for a valid agent credential, and never in the legacy mode', async () => {
    const { port } = await startBoard();
    expect((await request({ port, path: SESSION_PATH, method: 'POST' })).body).toContain('agent_credential_required');
    expect(
      (await request({ port, path: SESSION_PATH, method: 'POST', headers: bearer(`npa_${'x'.repeat(43)}`) })).body,
    ).toContain('invalid_agent_credential');
    expect((await request({ port, path: SESSION_PATH, method: 'POST', headers: bearer('mt_abc') })).status).toBe(401);
    expect((await request({ port, path: SESSION_PATH, headers: bearer(issue('r', 'read').secret) })).status).toBe(405);
    expect(
      (await request({ port, path: SNAPSHOT, headers: { cookie: `nanoclaw_agent_session_${port}=nbs_forged` } }))
        .status,
    ).toBe(401);

    const legacy = await startBoard({ mode: 'legacy' });
    const res = await request({
      port: legacy.port,
      path: SESSION_PATH,
      method: 'POST',
      headers: bearer(issue('w2', 'write').secret),
    });
    expect(res.status).toBe(405);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it("gives the Host's own renderer a read-only session that is not audited", async () => {
    const { server, port, audits } = await startBoard();
    const own = server.hostBrowserCookie!;
    expect(own.url).toBe(server.url);
    const cookie = { cookie: `${own.name}=${own.value}` };
    expect((await request({ port, path: '/widget/w1', headers: cookie })).status).toBe(200);
    expect(
      (
        await request({
          port,
          path: '/api/echo/write',
          method: 'POST',
          headers: { ...cookie, 'x-nanoclaw-panel-request': '1' },
        })
      ).status,
    ).toBe(403);
    await settled();
    expect(audits).toEqual([]);
  });
});

describe('legacy local listener', () => {
  it('is the default without a public entrance and behaves as before', async () => {
    const { server, port } = await startBoard({});
    expect(server.localBrowserAuth).toBe('legacy');
    expect(server.hostBrowserCookie).toBeUndefined();
    const page = await request({ port, path: '/runtime/' });
    expect(page.body).toContain(`<meta name="nanoclaw-loopback-token" content="${TOKEN}">`);
    expect((await request({ port, path: '/widget/w1' })).body).toBe(`<html>token=${TOKEN}</html>`);
    expect((await request({ port, path: SNAPSHOT })).status).toBe(403);
    expect((await request({ port, path: SNAPSHOT, headers: { 'x-nanoclaw-loopback-token': TOKEN } })).status).toBe(200);
    expect((await request({ port, path: '/api/pics/p1.png' })).status).toBe(200);
    expect((await request({ port, path: '/api/runtime-board/stream' })).status).toBe(200);
    const reader = issue('reader', 'read').secret;
    expect((await request({ port, path: '/api/auth/session', headers: bearer(reader) })).status).toBe(403);
  });

  it('can be chosen while a public entrance is configured', async () => {
    const { server, port } = await startBoard({ mode: 'legacy', publicListener: true });
    expect(server.localBrowserAuth).toBe('legacy');
    expect((await request({ port, path: '/runtime/' })).body).toContain(TOKEN);
  });
});

describe('panel API index', () => {
  it('describes the credentials-only gates and lists the session exchange', async () => {
    const { port } = await startBoard();
    const reader = issue('reader', 'read').secret;
    const index = JSON.parse(
      (await request({ port, path: '/api/runtime-board/api-index', headers: bearer(reader) })).body,
    ) as PanelApiIndexResponse;
    expect(index.localBrowserAuth).toBe('credentials');
    const find = (method: string, p: string) => index.endpoints.find((e) => e.method === method && e.path === p);
    expect(find('GET', SNAPSHOT)?.auth.local).toBe('credential');
    expect(find('GET', '/api/runtime-board/stream')?.auth.local).toBe('credential');
    expect(find('GET', '/assets/fonts/*')?.auth.local).toBe('host');
    expect(find('POST', '/api/auth/passkey/login/options')?.auth.local).toBe('refused');
    expect(find('POST', SESSION_PATH)?.auth).toMatchObject({ local: 'credential', public: 'denied' });
    expect(index.authLegend['local=credential']).toContain(SESSION_PATH);
  });
});
