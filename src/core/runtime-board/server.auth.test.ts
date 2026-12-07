import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { startRuntimeBoardServer, type RuntimeBoardServer } from './server.js';
import { closeDb } from '../../shared/db/connection.js';
import { resetSnapshotCacheForTests } from './snapshot-cache.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const TOKEN = 'fixed-loopback-token';
const servers: RuntimeBoardServer[] = [];

beforeEach(() => {
  initMigratedTestDb();
  resetSnapshotCacheForTests();
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
  resetSnapshotCacheForTests();
  closeDb();
});

async function startBoard(): Promise<{ board: RuntimeBoardServer; port: number }> {
  const webDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-auth-web-'));
  fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><html><head></head><body>board</body></html>');
  const board = await startRuntimeBoardServer({
    host: '127.0.0.1',
    port: 0,
    webDistDir,
    loopbackToken: TOKEN,
  });
  servers.push(board);
  return { board, port: Number(new URL(board.url).port) };
}

function rawRequest(opts: {
  port: number;
  path: string;
  method?: string;
  host?: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        path: opts.path,
        method: opts.method ?? 'GET',
        headers: { host: opts.host ?? `127.0.0.1:${opts.port}`, ...opts.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('runtime board loopback gate', () => {
  it('403s a request whose Host header is not a loopback literal (DNS rebinding)', async () => {
    const { port } = await startBoard();
    const res = await rawRequest({ port, path: '/runtime/', host: 'rebind.attacker.com:3010' });
    expect(res.status).toBe(403);
    expect(res.body).toContain('host_not_allowed');
  });

  it('serves the SPA under a loopback Host and injects the loopback token as a <meta>', async () => {
    const { port } = await startBoard();
    const res = await rawRequest({ port, path: '/runtime/', host: `127.0.0.1:${port}` });
    expect(res.status).toBe(200);
    expect(res.body).toContain(`<meta name="nanoclaw-loopback-token" content="${TOKEN}">`);
  });

  it('403s a same-origin /api request that is missing the loopback token', async () => {
    const { port } = await startBoard();
    const res = await rawRequest({ port, path: '/api/runtime-board/snapshot' });
    expect(res.status).toBe(403);
    expect(res.body).toContain('invalid_loopback_token');
  });

  it('passes a same-origin /api request bearing the correct loopback token', async () => {
    const { port } = await startBoard();
    const res = await rawRequest({
      port,
      path: '/api/runtime-board/snapshot',
      headers: { 'x-nanoclaw-loopback-token': TOKEN },
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).summary.sessions.total).toBe(0);
  });

  it('defaults a loopback bind to an authenticated local-operator session', async () => {
    const { port } = await startBoard();
    const res = await rawRequest({
      port,
      path: '/api/auth/session',
      headers: { 'x-nanoclaw-loopback-token': TOKEN },
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      configured: true,
      authenticated: true,
      username: 'local-operator',
      provider: 'local',
    });
  });

  it('403s a same-origin /api request bearing a wrong loopback token', async () => {
    const { port } = await startBoard();
    const res = await rawRequest({
      port,
      path: '/api/runtime-board/snapshot',
      headers: { 'x-nanoclaw-loopback-token': 'not-the-token' },
    });
    expect(res.status).toBe(403);
    expect(res.body).toContain('invalid_loopback_token');
  });

  it('does not let an arbitrary Authorization: Bearer request skip the loopback token', async () => {
    const { port } = await startBoard();
    const res = await rawRequest({
      port,
      path: '/api/runtime-board/snapshot',
      headers: { authorization: 'Bearer some-ci-token' },
    });
    expect(res.status).toBe(403);
    expect(res.body).toContain('invalid_loopback_token');
  });

  it('exempts the Chronicle SSE stream path from the loopback token, but not sibling routes', async () => {
    const { port } = await startBoard();
    const stream = await rawRequest({ port, path: '/api/chronicle/conversations/abc/stream' });
    expect(stream.status).not.toBe(403);
    const messages = await rawRequest({ port, path: '/api/chronicle/conversations/abc/messages' });
    expect(messages.status).toBe(403);
    expect(messages.body).toContain('invalid_loopback_token');
  });
});

describe('extension route token exemptions', () => {
  it('lets a route exempt its header-less browser reads and passes the listener and token to the handler', async () => {
    const webDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-auth-web-'));
    fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><html><head></head><body>b</body></html>');
    const contexts: Array<{ listener: string; loopbackToken: string | null }> = [];
    const board = await startRuntimeBoardServer({
      host: '127.0.0.1',
      port: 0,
      webDistDir,
      loopbackToken: TOKEN,
      extensionRoutes: [
        {
          name: 'pictures',
          pathPrefix: '/api/pictures/',
          endpoints: [],
          tokenExempt: (method, pathname) => method === 'GET' && pathname.endsWith('.png'),
          handle: async (_method, _pathname, _req, res, context) => {
            contexts.push({ listener: context.listener, loopbackToken: context.loopbackToken });
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('ok');
            return true;
          },
        },
      ],
    });
    servers.push(board);
    const port = Number(new URL(board.url).port);

    expect((await rawRequest({ port, path: '/api/pictures/a.png' })).status).toBe(200);
    expect((await rawRequest({ port, path: '/api/pictures/a.json' })).status).toBe(403);
    expect(
      (await rawRequest({ port, path: '/api/pictures/a.json', headers: { 'x-nanoclaw-loopback-token': TOKEN } }))
        .status,
    ).toBe(200);
    expect(contexts).toEqual([
      { listener: 'local', loopbackToken: TOKEN },
      { listener: 'local', loopbackToken: TOKEN },
    ]);
  });

  it('keeps session attachments behind the loopback token and refuses a traversal name', async () => {
    const { port } = await startBoard();
    const path = '/api/runtime-board/sessions/s1/attachments/inbox/msg-1/photo.png';
    expect((await rawRequest({ port, path })).status).toBe(403);
    const headers = { 'x-nanoclaw-loopback-token': TOKEN };
    expect((await rawRequest({ port, path, headers })).status).toBe(404);
    const real = '-1003941184946:11552:qa2_agent';
    for (const segment of [real, encodeURIComponent(real)]) {
      const status = (await rawRequest({ port, path: path.replace('msg-1', segment), headers })).status;
      expect(status).toBe(404);
    }
    expect((await rawRequest({ port, path: path.replace('msg-1', 'a%2Fb'), headers })).status).toBe(400);
    expect((await rawRequest({ port, path: path.replace('photo.png', '..%2F..%2Fsecret.png'), headers })).status).toBe(
      400,
    );
  });
});
