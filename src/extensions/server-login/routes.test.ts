import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { WebSocketServer, WebSocket } from 'ws';
import { startRuntimeBoardServer, type RuntimeBoardServer } from '../../core/runtime-board/server.js';
import { DashboardAuthGateway } from '../../shared/dashboard-auth/gateway.js';
import type { PasskeyAuthenticator } from '../../shared/dashboard-auth/passkey.js';
import { LoginSessions } from './session.js';
import { createLoginRoutes } from './routes.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function fixture(terminal = false, localBrowserAuth: 'legacy' | 'credentials' = 'legacy') {
  let now = Math.floor(Date.now() / 1000);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ncl-'));
  const socketPath = path.join(directory, 'web.sock');
  cleanups.push(async () => fs.rmSync(directory, { recursive: true, force: true }));
  const received: { path?: string; authorization?: string; host?: string; origin?: string; protocol?: string }[] = [];
  const upstream = http.createServer((req, res) => {
    received.push({ path: req.url, authorization: req.headers.authorization, host: req.headers.host });
    if (terminal && req.url === '/api/server-login/terminal/') {
      res.setHeader('content-type', 'text/html');
      res.end('<html><head><script src="/api/server-login/terminal/js/gotty.js"></script></head><body></body></html>');
      return;
    }
    res.end('noVNC fixture');
  });
  const ws = new WebSocketServer({ server: upstream });
  ws.on('connection', (socket, req) => {
    received.push({
      path: req.url,
      authorization: req.headers.authorization,
      host: req.headers.host,
      origin: req.headers.origin,
      protocol: req.headers['sec-websocket-protocol'],
    });
    socket.on('message', (data) => socket.send(data));
  });
  await new Promise<void>((resolve) =>
    terminal ? upstream.listen(0, '127.0.0.1', resolve) : upstream.listen(socketPath, resolve),
  );
  cleanups.push(async () => {
    for (const client of ws.clients) client.terminate();
    ws.close();
    await new Promise<void>((r) => upstream.close(() => r()));
  });
  const stop = vi.fn(async () => {});
  const sessions = new LoginSessions(async () => ({
    endpoint: terminal
      ? {
          host: '127.0.0.1' as const,
          port: (upstream.address() as import('node:net').AddressInfo).port,
          authorization: 'Basic fixture-service-auth',
        }
      : { socketPath },
    saveX: async () => {},
    extend: async () => {},
    stop,
    exited: new Promise(() => {}),
  }));
  cleanups.push(() => sessions.close());
  const gateway = new DashboardAuthGateway({
    secret: crypto.randomBytes(32),
    isConfigured: () => true,
    recordAudit: () => {},
    now: () => now,
  });
  const passkeys = { hasPasskeys: () => true } as PasskeyAuthenticator;
  const board = await startRuntimeBoardServer({
    host: '127.0.0.1',
    port: 0,
    webDistDir: os.tmpdir(),
    loopbackToken: 'test-loopback',
    localBrowserAuth,
    extensionRoutes: [
      createLoginRoutes(sessions, async () => ({
        state: 'running',
        identity: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:12:34:0',
        windows: 1,
        panes: 2,
        deadPanes: 0,
      })),
    ],
    runtimeBoardWrite: { recordAudit: () => {} },
    publicListener: { origin: new URL('https://nano.test'), port: 0, gateway, passkeys },
  });
  cleanups.push(() => board.close());
  const cookie = gateway
    .startSession('operator')
    .setCookies.map((c) => c.split(';')[0])
    .join('; ');
  const headers = { host: 'nano.test', origin: 'https://nano.test', cookie };
  return {
    board,
    sessions,
    headers,
    stop,
    received,
    expire: () => {
      now += 13 * 60 * 60;
    },
    authenticate: () => ({
      ...headers,
      cookie: gateway
        .startSession('operator')
        .setCookies.map((c) => c.split(';')[0])
        .join('; '),
    }),
  };
}
function request(board: RuntimeBoardServer, path: string, method: string, headers: Record<string, string>) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request(`${board.publicListenerUrl}${path}`, { method, headers }, (res) => {
      let body = '';
      res.on('data', (data) => (body += data));
      res.on('end', () => resolve({ status: res.statusCode!, body }));
    });
    req.on('error', reject);
    req.end();
  });
}
function connect(board: RuntimeBoardServer, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${board.publicListenerUrl!.replace('http:', 'ws:')}${path}`, ['webtty'], { headers });
    socket.on('unexpected-response', (_req, res) => {
      res.resume();
      socket.terminate();
      resolve(res.statusCode!);
    });
    socket.on('open', () => socket.send('keyboard-test'));
    socket.on('message', (data) => {
      expect(data.toString()).toBe('keyboard-test');
      socket.close();
      resolve(101);
    });
    socket.on('error', (error) => {
      if (!String(error).includes('closed before')) reject(error);
    });
  });
}
describe('login window entry gates', () => {
  it('keeps terminal assets and sockets reachable while a temporary login is open', async () => {
    const { board, sessions, headers, stop } = await fixture(true);
    await request(board, '/api/server-login/start/terminal', 'POST', headers);
    const terminal = sessions.status();
    expect((await request(board, '/api/server-login/start/claude-code', 'POST', headers)).status).toBe(200);
    expect(sessions.status()?.purpose).toBe('claude-code');
    const login = sessions.status()!;
    expect((await request(board, '/api/server-login/terminal/', 'GET', headers)).status).toBe(200);
    expect(await connect(board, '/api/server-login/terminal/ws', headers)).toBe(101);
    expect(stop).not.toHaveBeenCalled();
    const closed = await request(board, `/api/server-login/stop/${login.id}`, 'POST', headers);
    expect(JSON.parse(closed.body).session).toEqual(terminal);
    expect(sessions.status()).toEqual(terminal);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(await connect(board, '/api/server-login/terminal/ws', headers)).toBe(101);
    expect((await request(board, `/api/server-login/stop/${login.id}`, 'POST', headers)).status).toBe(400);
    expect((await request(board, '/api/server-login/stop', 'POST', headers)).status).toBe(404);
    expect(sessions.status()).toEqual(terminal);
    expect(stop).toHaveBeenCalledTimes(1);
    await request(board, `/api/server-login/stop/${terminal!.id}`, 'POST', headers);
    expect(stop).toHaveBeenCalledTimes(2);
  });
  it.each(['terminal', 'browser', 'claude-desktop'] as const)(
    'disconnects expired authentication without stopping %s, then reconnects',
    async (purpose) => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const { board, sessions, headers, stop, expire, authenticate } = await fixture(purpose === 'terminal');
      await request(board, `/api/server-login/start/${purpose}`, 'POST', headers);
      const original = sessions.status();
      const viewer =
        purpose === 'terminal' ? '/api/server-login/terminal/' : `/api/server-login/view/${original!.id}/vnc.html`;
      const stream =
        purpose === 'terminal' ? '/api/server-login/terminal/ws' : `/api/server-login/view/${original!.id}/websockify`;
      const socket = new WebSocket(`${board.publicListenerUrl!.replace('http:', 'ws:')}${stream}`, ['webtty'], {
        headers,
      });
      await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      });
      const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
      expire();
      vi.advanceTimersByTime(10_000);
      await closed;
      expect(stop).not.toHaveBeenCalled();
      expect(sessions.status()).toEqual(original);
      expect((await request(board, viewer, 'GET', headers)).status).toBe(401);
      expect(await connect(board, stream, authenticate())).toBe(101);
      expect(stop).not.toHaveBeenCalled();
      await request(board, `/api/server-login/stop/${original!.id}`, 'POST', authenticate());
      expect(stop).toHaveBeenCalledTimes(1);
    },
    20_000,
  );
  it.each(['claude-code', 'claude-code-token', 'claude-desktop'])(
    'opens %s only through the authenticated public entry',
    async (purpose) => {
      const { board, sessions, headers } = await fixture();
      expect(
        (
          await request(board, `/api/server-login/start/${purpose}`, 'POST', {
            host: 'nano.test',
            origin: 'https://nano.test',
          })
        ).status,
      ).toBe(401);
      expect(sessions.status()).toBeNull();
      const result = await request(board, `/api/server-login/start/${purpose}`, 'POST', headers);
      expect(result.status).toBe(200);
      const { session } = JSON.parse(result.body);
      expect(session.purpose).toBe(purpose);
      expect(session.viewerUrl).toContain('/vnc.html?');
      expect(session.viewerUrl).not.toContain('/terminal/');
      expect((await request(board, `/api/server-login/save-x/${session.id}`, 'POST', headers)).status).toBe(400);
    },
  );
  it.each(['x', 'claude-desktop'])(
    'requires passkey authentication for %s start, assets and WebSocket; rejects foreign Origin',
    async (purpose) => {
      const { board, sessions, headers } = await fixture();
      expect(
        (
          await request(board, `/api/server-login/start/${purpose}`, 'POST', {
            host: 'nano.test',
            origin: 'https://nano.test',
          })
        ).status,
      ).toBe(401);
      expect(sessions.status()).toBeNull();
      expect(
        (
          await request(board, `/api/server-login/start/${purpose}`, 'POST', {
            ...headers,
            origin: 'https://evil.test',
          })
        ).status,
      ).toBe(403);
      const started = await request(board, `/api/server-login/start/${purpose}`, 'POST', headers);
      expect(started.status).toBe(200);
      const { session } = JSON.parse(started.body);
      const base = `/api/server-login/view/${session.id}/`;
      expect((await request(board, `${base}vnc.html`, 'GET', { host: 'nano.test' })).status).toBe(401);
      expect((await request(board, `${base}vnc.html`, 'GET', headers)).body).toBe('noVNC fixture');
      expect(await connect(board, `${base}websockify`, { host: 'nano.test', origin: 'https://nano.test' })).toBe(401);
      expect(await connect(board, `${base}websockify`, { ...headers, origin: 'https://evil.test' })).toBe(403);
      expect(await connect(board, `${base}websockify`, headers)).toBe(101);
      await request(board, `/api/server-login/stop/${session.id}`, 'POST', headers);
      expect(await connect(board, `${base}websockify`, headers)).toBe(404);
    },
  );
  it('does not accept a stale window id or save a Claude session as X', async () => {
    const { board, headers } = await fixture();
    const started = await request(board, '/api/server-login/start/claude', 'POST', headers);
    const { session } = JSON.parse(started.body);
    const response = await request(board, `/api/server-login/save-x/${session.id}`, 'POST', headers);
    expect(response.status).toBe(400);
    expect(response.body).toContain('login_not_found');
  });
  it('extends a temporary window by one step per request up to the limit and refuses a tool without expiry', async () => {
    const { board, headers } = await fixture();
    const started = await request(board, '/api/server-login/start/x', 'POST', headers);
    const { session } = JSON.parse(started.body);
    expect(session.canExtend).toBe(true);
    const first = JSON.parse((await request(board, `/api/server-login/extend/${session.id}`, 'POST', headers)).body);
    expect(Date.parse(first.session.expiresAt) - Date.parse(session.expiresAt)).toBe(30 * 60_000);
    await request(board, `/api/server-login/extend/${session.id}`, 'POST', headers);
    const third = await request(board, `/api/server-login/extend/${session.id}`, 'POST', headers);
    expect(JSON.parse(third.body).session.canExtend).toBe(false);
    const refused = await request(board, `/api/server-login/extend/${session.id}`, 'POST', headers);
    expect(refused.status).toBe(400);
    expect(refused.body).toContain('login_extend_limit');
    expect((await request(board, `/api/server-login/extend/${'0'.repeat(48)}`, 'POST', headers)).status).toBe(400);
    expect((await request(board, '/api/server-login/extend/not-an-id', 'POST', headers)).status).toBe(404);
    expect(
      (
        await request(board, `/api/server-login/extend/${session.id}`, 'POST', {
          host: 'nano.test',
          origin: 'https://nano.test',
        })
      ).status,
    ).toBe(401);
  });
  it('protects every terminal asset and websocket, preserves paths and exposes no runtime credentials', async () => {
    const { board, sessions, headers, received } = await fixture(true);
    await request(board, '/api/server-login', 'GET', headers);
    expect(sessions.status()).toBeNull();
    expect(
      (
        await request(board, '/api/server-login/start/terminal', 'POST', {
          host: 'nano.test',
          origin: 'https://nano.test',
        })
      ).status,
    ).toBe(401);
    const started = await request(board, '/api/server-login/start/terminal', 'POST', headers);
    expect(started.status).toBe(200);
    const { session } = JSON.parse(started.body);
    expect(session.purpose).toBe('terminal');
    expect(session.viewerUrl).toBe('/api/server-login/terminal/');
    expect(started.body).not.toContain('socketPath');
    const wrapper = await request(board, '/api/server-login/terminal/', 'GET', headers);
    expect(wrapper.body).toContain('terminal-transport');
    expect(wrapper.body).toContain('window.terminalIdentity="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:12:34:0"');
    expect((await request(board, '/api/server-login/terminal/status', 'GET', headers)).body).toContain('deadPanes');
    const client = await request(
      board,
      '/api/server-login/terminal/client/?identity=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:12:34:0',
      'GET',
      headers,
    );
    expect(client.status).toBe(200);
    expect(client.body).toContain('/api/server-login/terminal/client/js/gotty.js');
    expect(client.body).toContain('background:#101214 !important');
    expect(client.body.indexOf('window.WebSocket')).toBeLessThan(client.body.indexOf('src="'));
    expect((await request(board, '/api/server-login/terminal/client/?identity=stale', 'GET', headers)).status).toBe(
      409,
    );
    expect(await connect(board, '/api/server-login/terminal/client/ws?identity=stale', headers)).toBe(409);
    expect(
      await connect(
        board,
        '/api/server-login/terminal/client/ws?identity=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:12:34:0',
        headers,
      ),
    ).toBe(101);
    for (const asset of ['auth_token.js', 'config.js', 'js/gotty.js', 'css/index.css']) {
      const pathname = `/api/server-login/terminal/${asset}`;
      expect((await request(board, pathname, 'GET', { host: 'nano.test' })).status).toBe(401);
      expect((await request(board, pathname, 'GET', { ...headers, authorization: 'Basic attacker' })).status).toBe(200);
      expect(received.at(-1)).toEqual({
        path: pathname,
        host: 'nano.test',
        authorization: 'Basic fixture-service-auth',
      });
    }
    expect(
      await connect(board, '/api/server-login/terminal/ws', { host: 'nano.test', origin: 'https://nano.test' }),
    ).toBe(401);
    expect(await connect(board, '/api/server-login/terminal/ws', { ...headers, origin: 'https://evil.test' })).toBe(
      403,
    );
    expect(await connect(board, '/api/server-login/terminal/ws', headers)).toBe(101);
    expect(received.at(-1)).toMatchObject({
      path: '/api/server-login/terminal/ws',
      host: 'nano.test',
      origin: 'https://nano.test',
      protocol: 'webtty',
      authorization: 'Basic fixture-service-auth',
    });
    expect((await request(board, `/api/server-login/save-x/${session.id}`, 'POST', headers)).status).toBe(400);
    await request(board, `/api/server-login/stop/${session.id}`, 'POST', headers);
    expect(sessions.status()).toBeNull();
    expect((await request(board, '/api/server-login/terminal/auth_token.js', 'GET', headers)).status).toBe(404);
  });
  it('rejects local-listener access even with the local SPA token', async () => {
    const { board, headers } = await fixture(true);
    await request(board, '/api/server-login/start/terminal', 'POST', headers);
    const local = { ...board, publicListenerUrl: board.url };
    const host = new URL(board.url).host;
    for (const pathname of [
      '/api/server-login',
      '/api/server-login/start/terminal',
      '/api/server-login/start/claude-desktop',
      '/api/server-login/terminal/auth_token.js',
    ]) {
      const method = pathname.includes('/start/') ? 'POST' : 'GET';
      expect(
        (await request(local, pathname, method, { host, 'x-nanoclaw-loopback-token': 'test-loopback' })).status,
      ).toBe(401);
    }
    expect(await connect(local, '/api/server-login/terminal/ws', { host, origin: `http://${host}` })).toBe(401);
  });
  it('hands the local listener no page token and no login page when it takes credentials only', async () => {
    const { board, headers } = await fixture(true, 'credentials');
    expect((await request(board, '/api/server-login/start/terminal', 'POST', headers)).status).toBe(200);
    const local = { ...board, publicListenerUrl: board.url };
    const host = new URL(board.url).host;
    const identity = encodeURIComponent('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:12:34:0');
    const page = await request(local, '/runtime/server-login', 'GET', { host });
    expect(page.status).toBe(302);
    expect(page.body).not.toContain('test-loopback');
    for (const pathname of [
      '/api/server-login',
      '/api/server-login/terminal/',
      `/api/server-login/terminal/client/?identity=${identity}`,
    ]) {
      const res = await request(local, pathname, 'GET', { host, 'x-nanoclaw-loopback-token': 'test-loopback' });
      expect({ pathname, status: res.status }).toEqual({ pathname, status: 401 });
      expect(res.body).not.toContain('test-loopback');
    }
    expect(await connect(local, '/api/server-login/terminal/ws', { host, origin: `http://${host}` })).toBe(401);
  });
});
