import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { startRuntimeBoardServer, type RuntimeBoardServer } from './server.js';
import { markSnapshotDirty, realtimeHub } from './realtime-hub.js';
import { ACCESS_COOKIE, DashboardAuthGateway } from '../../shared/dashboard-auth/gateway.js';
import type { PasskeyAuthenticator } from '../../shared/dashboard-auth/passkey.js';

const LOOPBACK = 'fixed-loopback-token';
const PUBLIC_HOST = 'nano.example.test';
const PUBLIC_ORIGIN = `https://${PUBLIC_HOST}`;
const SECRET = crypto.randomBytes(32);

const servers: RuntimeBoardServer[] = [];
afterEach(async () => {
  realtimeHub.closeAllSse();
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function startBoard(
  gateway?: DashboardAuthGateway,
): Promise<{ port: number; publicPort: number; board: RuntimeBoardServer }> {
  const webDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-rt-web-'));
  fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><html><head></head><body>board</body></html>');
  const board = await startRuntimeBoardServer({
    host: '127.0.0.1',
    port: 0,
    webDistDir,
    loopbackToken: LOOPBACK,
    localBrowserAuth: 'legacy',
    publicListener: gateway
      ? {
          origin: new URL(PUBLIC_ORIGIN),
          port: 0,
          gateway,
          passkeys: { origin: PUBLIC_ORIGIN, hasPasskeys: () => true } as PasskeyAuthenticator,
        }
      : undefined,
  });
  servers.push(board);
  return {
    port: Number(new URL(board.url).port),
    publicPort: board.publicListenerUrl ? Number(new URL(board.publicListenerUrl).port) : 0,
    board,
  };
}

function makeGateway(): DashboardAuthGateway {
  return new DashboardAuthGateway({ secret: SECRET, isConfigured: () => true, recordAudit: () => {} });
}

function rawRequest(opts: {
  port: number;
  path: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        path: opts.path,
        method: 'GET',
        headers: { host: `127.0.0.1:${opts.port}`, ...opts.headers },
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

function openStream(opts: { port: number; path: string; headers?: Record<string, string> }): Promise<{
  status: number;
  contentType: string;
  waitFor: (substr: string, ms?: number) => Promise<void>;
  ended: Promise<void>;
  close: () => void;
}> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        path: opts.path,
        method: 'GET',
        headers: { host: `127.0.0.1:${opts.port}`, ...opts.headers },
      },
      (res) => {
        let buf = '';
        const pending: Array<{ substr: string; resolve: () => void; timer: NodeJS.Timeout }> = [];
        const ended = new Promise<void>((endResolve) => {
          res.once('end', endResolve);
          res.once('aborted', endResolve);
          res.once('error', endResolve);
        });
        res.setEncoding('utf8');
        res.on('data', (c: string) => {
          buf += c;
          for (const p of pending.slice()) {
            if (buf.includes(p.substr)) {
              clearTimeout(p.timer);
              p.resolve();
              pending.splice(pending.indexOf(p), 1);
            }
          }
        });
        resolve({
          status: res.statusCode ?? 0,
          contentType: String(res.headers['content-type'] ?? ''),
          ended,
          waitFor: (substr, ms = 1500) =>
            new Promise<void>((r, j) => {
              if (buf.includes(substr)) return r();
              const timer = setTimeout(
                () => j(new Error(`timeout waiting for "${substr}"; got: ${JSON.stringify(buf)}`)),
                ms,
              );
              pending.push({ substr, resolve: r, timer });
            }),
          close: () => req.destroy(),
        });
      },
    );
    req.on('error', () => {});
    req.end();
  });
}

describe('runtime-board realtime SSE downlink (S1b)', () => {
  it('exempts the board stream from the loopback token, but not sibling JSON routes', async () => {
    const { port } = await startBoard();
    const stream = await openStream({ port, path: '/api/runtime-board/stream' });
    expect(stream.status).toBe(200);
    expect(stream.contentType).toBe('text/event-stream');
    stream.close();

    const snap = await rawRequest({ port, path: '/api/runtime-board/snapshot' });
    expect(snap.status).toBe(403);
    expect(snap.body).toContain('invalid_loopback_token');
  });

  it('delivers a markSnapshotDirty ping to an open board stream as a data frame', async () => {
    const { port } = await startBoard();
    const stream = await openStream({ port, path: '/api/runtime-board/stream' });
    expect(stream.status).toBe(200);
    await stream.waitFor(': connected');

    markSnapshotDirty();
    await stream.waitFor('"type":"snapshot-dirty"');
    stream.close();
  });

  it('exempts the per-session stream from the loopback token too', async () => {
    const { port } = await startBoard();
    const stream = await openStream({ port, path: '/api/runtime-board/sessions/s1/stream' });
    expect(stream.status).toBe(200);
    expect(stream.contentType).toBe('text/event-stream');
    stream.close();
  });

  it('sits behind the passkey session cookie on the public listener: 401 without a cookie, 200 with one', async () => {
    const gateway = makeGateway();
    const { publicPort } = await startBoard(gateway);
    const host = { host: PUBLIC_HOST };

    const noCookie = await rawRequest({ port: publicPort, path: '/api/runtime-board/stream', headers: host });
    expect(noCookie.status).toBe(401);

    const { setCookies } = gateway.startSession('operator');
    const accessPair = setCookies.find((c) => c.startsWith(`${ACCESS_COOKIE}=`))!.split(';')[0];
    const withCookie = await openStream({
      port: publicPort,
      path: '/api/runtime-board/stream',
      headers: { ...host, cookie: accessPair },
    });
    expect(withCookie.status).toBe(200);
    expect(withCookie.contentType).toBe('text/event-stream');
    withCookie.close();
  });

  it('actively ends board and session streams so the HTTP server can close', async () => {
    const { port, board } = await startBoard();
    const boardStream = await openStream({ port, path: '/api/runtime-board/stream' });
    const sessionStream = await openStream({ port, path: '/api/runtime-board/sessions/s1/stream' });
    await Promise.all([boardStream.waitFor(': connected'), sessionStream.waitFor(': connected')]);

    realtimeHub.closeAllSse();
    await Promise.all([boardStream.ended, sessionStream.ended]);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        board.close(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Runtime Board close timed out')), 2_000);
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    servers.splice(servers.indexOf(board), 1);

    expect(realtimeHub.subscriberCount('board')).toBe(0);
    expect(realtimeHub.subscriberCount('session:s1')).toBe(0);
  });
});
