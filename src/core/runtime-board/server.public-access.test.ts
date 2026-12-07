import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { startRuntimeBoardServer, type RuntimeBoardServer } from './server.js';
import type { RecordAuditEventInput } from '../../shared/db/audit-events.js';
import type { PublicAccessBackend, WriteOpReceipt } from './write-routes.js';
import { DashboardAuthGateway } from '../../shared/dashboard-auth/gateway.js';
import type { PasskeyAuthenticator } from '../../shared/dashboard-auth/passkey.js';
import {
  validatePublicAccessInput,
  type PublicAccessState,
} from '../../shared/runtime-board/public-access-settings.js';

const LOOPBACK = 'fixed-loopback-token';
const PUBLIC_HOST = 'nano.example.test';
const PUBLIC_ORIGIN = `https://${PUBLIC_HOST}`;
const PATH = '/api/runtime-board/public-access';
const loop = { 'x-nanoclaw-loopback-token': LOOPBACK, 'content-type': 'application/json' };

const servers: RuntimeBoardServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

function passkeys(): PasskeyAuthenticator {
  const unused = () => {
    throw new Error('not exercised');
  };
  return {
    origin: PUBLIC_ORIGIN,
    hasPasskeys: () => true,
    loginOptions: unused,
    verifyLogin: unused,
    registrationOptions: unused,
    verifyRegistration: unused,
    issueEnrollmentLink: unused,
    list: () => [],
    syncState: unused,
    rename: unused,
    remove: unused,
  } as unknown as PasskeyAuthenticator;
}

function baseState(over: Partial<PublicAccessState> = {}): PublicAccessState {
  return {
    status: 'disabled',
    running: null,
    configured: null,
    fromEnvironment: false,
    rehearsal: false,
    localPort: 3010,
    installDir: '/srv/synthetic-install',
    ...over,
  };
}

async function startBoard(state: PublicAccessState = baseState()) {
  const audit: RecordAuditEventInput[] = [];
  const receipts: WriteOpReceipt[] = [];
  const store = vi.fn();
  const publicAccess: PublicAccessBackend = {
    state: () => state,
    validate: (origin, port) => validatePublicAccessInput(origin, port, state.localPort),
    store,
  };
  const webDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-access-web-'));
  fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><html><head></head><body>board</body></html>');
  const gateway = new DashboardAuthGateway({
    secret: crypto.randomBytes(32),
    isConfigured: () => true,
    recordAudit: () => {},
  });
  const board = await startRuntimeBoardServer({
    host: '127.0.0.1',
    port: 0,
    webDistDir,
    loopbackToken: LOOPBACK,
    localBrowserAuth: 'legacy',
    publicListener: { origin: new URL(PUBLIC_ORIGIN), port: 0, gateway, passkeys: passkeys() },
    runtimeBoardWrite: {
      publicAccess,
      recordAudit: (input) => audit.push(input),
      publishReceipt: (receipt) => receipts.push(receipt),
    },
  });
  servers.push(board);
  const cookie = gateway
    .startSession('operator')
    .setCookies.map((c) => c.split(';')[0])
    .join('; ');
  return {
    port: Number(new URL(board.url).port),
    publicPort: Number(new URL(board.publicListenerUrl!).port),
    session: { host: PUBLIC_HOST, origin: PUBLIC_ORIGIN, cookie },
    anonymous: { host: PUBLIC_HOST, origin: PUBLIC_ORIGIN },
    audit,
    receipts,
    store,
  };
}

function request(opts: { port: number; method?: string; headers?: Record<string, string>; body?: unknown }) {
  return new Promise<{ status: number; json: Record<string, unknown> | null }>((resolve, reject) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        path: PATH,
        method: opts.method ?? 'GET',
        headers: { host: `127.0.0.1:${opts.port}`, ...opts.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown> | null = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const input = { origin: 'https://panel.example.com', port: 3011 };

describe('public-access setting on the board server', () => {
  it('answers every public request with 404, signed in or not, and never reaches the backend', async () => {
    const board = await startBoard();
    for (const method of ['GET', 'POST']) {
      for (const headers of [board.session, board.anonymous]) {
        const res = await request({
          port: board.publicPort,
          method,
          headers: { ...headers, 'content-type': 'application/json' },
          body: method === 'POST' ? { ...input, confirm: true } : undefined,
        });
        expect(res.status).toBe(404);
      }
    }
    expect(board.store).not.toHaveBeenCalled();
    expect(board.audit).toEqual([]);
  });

  it('reads the state on the local entry and refuses without the loopback token', async () => {
    const board = await startBoard(
      baseState({ status: 'pending', configured: { origin: input.origin, port: input.port } }),
    );
    expect((await request({ port: board.port })).status).toBe(403);
    const res = await request({ port: board.port, headers: loop });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ ok: true, status: 'pending', configured: input, localPort: 3010 });
  });

  it.each([
    [{ origin: 'http://panel.example.com', port: 3011 }, 'origin_not_https'],
    [{ origin: 'https://panel.example.com/admin', port: 3011 }, 'origin_not_bare'],
    [{ origin: 'https://127.0.0.1', port: 3011 }, 'origin_host_invalid'],
    [{ origin: 'panel', port: 3011 }, 'origin_invalid'],
    [{ origin: input.origin, port: 70000 }, 'port_invalid'],
    [{ origin: input.origin, port: 3010 }, 'port_conflict'],
  ])('rejects %j with %s and writes nothing', async (body, error) => {
    const board = await startBoard();
    const res = await request({ port: board.port, method: 'POST', headers: loop, body: { ...body, confirm: true } });
    expect(res.status).toBe(400);
    expect(res.json).toMatchObject({ ok: false, error });
    expect(board.store).not.toHaveBeenCalled();
    expect(board.audit).toEqual([]);
  });

  it('asks for confirmation first, then stores, audits and publishes a receipt once per operation', async () => {
    const board = await startBoard();
    const first = await request({ port: board.port, method: 'POST', headers: loop, body: { ...input, opId: 'op-1' } });
    expect(first).toMatchObject({
      status: 200,
      json: { requiresConfirm: true, origin: input.origin, port: input.port },
    });
    expect(board.store).not.toHaveBeenCalled();
    const body = { ...input, opId: 'op-1', confirm: true };
    const done = await request({ port: board.port, method: 'POST', headers: loop, body });
    expect(done).toMatchObject({ status: 200, json: { ok: true, effective: 'host-restart', ...input } });
    expect(board.store).toHaveBeenCalledWith({ origin: input.origin, port: input.port }, 'local-operator', 'op-1');
    expect(board.audit.map((entry) => entry.status)).toEqual(['requested', 'succeeded']);
    expect(board.audit[0]).toMatchObject({ action: 'runtime_board.public_access.set', actorKind: 'user' });
    expect(board.receipts).toHaveLength(1);
    await request({ port: board.port, method: 'POST', headers: loop, body });
    expect(board.store).toHaveBeenCalledTimes(1);
  });

  it('refuses to write when the environment sets the listener, it is already running, or in a rehearsal', async () => {
    for (const [state, status, error] of [
      [baseState({ fromEnvironment: true }), 409, 'public_access_from_environment'],
      [
        baseState({ status: 'enabled', running: { origin: input.origin, port: input.port } }),
        409,
        'public_access_enabled',
      ],
      [baseState({ rehearsal: true }), 403, 'public_access_rehearsal'],
    ] as const) {
      const board = await startBoard(state);
      const res = await request({ port: board.port, method: 'POST', headers: loop, body: { ...input, confirm: true } });
      expect(res).toMatchObject({ status, json: { ok: false, error } });
      expect(board.store).not.toHaveBeenCalled();
    }
  });

  it('records a failed store as a failed operation', async () => {
    const board = await startBoard();
    board.store.mockImplementation(() => {
      throw new Error('private storage detail');
    });
    const res = await request({ port: board.port, method: 'POST', headers: loop, body: { ...input, confirm: true } });
    expect(res).toMatchObject({ status: 500, json: { ok: false, error: 'public_access_store_failed' } });
    expect(JSON.stringify(res.json)).not.toContain('private storage detail');
    expect(board.audit.map((entry) => entry.status)).toEqual(['requested', 'failed']);
  });
});
