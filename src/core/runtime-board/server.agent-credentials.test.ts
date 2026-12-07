import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { startRuntimeBoardServer, type RuntimeBoardServer } from './server.js';
import { closeDb } from '../../shared/db/connection.js';
import { resetSnapshotCacheForTests } from './snapshot-cache.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';
import type { BoardRoute, BoardRouteContext } from '../../shared/contracts/host-service.js';
import type { RecordAuditEventInput } from '../../shared/db/audit-events.js';
import {
  agentCredentialAudit,
  createAgentCredentialVerifier,
  issueAgentCredential,
  listAgentCredentials,
  revokeAgentCredential,
  revokeAllAgentCredentials,
} from '../../shared/runtime-board/agent-credentials.js';
import { PUBLIC_ACCESS_PATH } from '../../shared/runtime-board/public-access-settings.js';

const TOKEN = 'fixed-loopback-token';
const servers: RuntimeBoardServer[] = [];
let dir: string;
let file: string;

beforeEach(() => {
  initMigratedTestDb();
  resetSnapshotCacheForTests();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-agent-credentials-'));
  file = path.join(dir, 'runtime-board', 'agent-credentials.json');
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
  resetSnapshotCacheForTests();
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Board {
  port: number;
  audits: RecordAuditEventInput[];
  contexts: BoardRouteContext[];
}

async function startBoard(
  options: { enabled?: boolean; centralAudit?: boolean; routes?: BoardRoute[] } = {},
): Promise<Board> {
  const webDistDir = fs.mkdtempSync(path.join(dir, 'web-'));
  fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><html><head></head><body>b</body></html>');
  const audits: RecordAuditEventInput[] = [];
  const contexts: BoardRouteContext[] = [];
  const echo: BoardRoute = {
    name: 'echo',
    pathPrefix: '/api/echo/',
    endpoints: [],
    handle: async (_method, _pathname, _req, res, context) => {
      contexts.push(context);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
      return true;
    },
  };
  const board = await startRuntimeBoardServer({
    host: '127.0.0.1',
    port: 0,
    webDistDir,
    loopbackToken: TOKEN,
    extensionRoutes: [echo, ...(options.routes ?? [])],
    agentCredentials: {
      enabled: options.enabled ?? true,
      verify: createAgentCredentialVerifier(file),
      recordAudit: options.centralAudit ? undefined : (row) => audits.push(row),
    },
  });
  servers.push(board);
  return { port: Number(new URL(board.url).port), audits, contexts };
}

function request(opts: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; body: string }> {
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
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(opts.method === 'POST' ? '{}' : undefined);
  });
}

const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });
const SNAPSHOT = '/api/runtime-board/snapshot';

async function settled(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

describe('Bearer values the local listener does not know', () => {
  it('ignores an arbitrary Bearer value: without the loopback token the request is refused', async () => {
    const { port } = await startBoard();
    for (const method of ['GET', 'POST']) {
      const res = await request({ port, path: SNAPSHOT, method, headers: bearer('x') });
      expect(res.status).toBe(403);
      expect(res.body).toContain('invalid_loopback_token');
    }
    const write = await request({ port, path: '/api/echo/write', method: 'POST', headers: bearer('some-ci-token') });
    expect(write.status).toBe(403);
  });

  it('still serves the browser panel that carries the loopback token, with or without another Bearer', async () => {
    const { port } = await startBoard();
    expect((await request({ port, path: SNAPSHOT, headers: { 'x-nanoclaw-loopback-token': TOKEN } })).status).toBe(200);
    expect(
      (await request({ port, path: SNAPSHOT, headers: { 'x-nanoclaw-loopback-token': TOKEN, ...bearer('x') } })).status,
    ).toBe(200);
  });

  it('answers 401 to a value shaped like an agent credential that was never issued', async () => {
    const { port, audits } = await startBoard();
    const res = await request({ port, path: SNAPSHOT, headers: bearer(`npa_${'A'.repeat(43)}`) });
    expect(res.status).toBe(401);
    expect(res.body).toContain('invalid_agent_credential');
    const both = await request({
      port,
      path: SNAPSHOT,
      headers: { 'x-nanoclaw-loopback-token': TOKEN, ...bearer('npa_wrong') },
    });
    expect(both.status).toBe(401);
    expect(audits).toEqual([]);
  });

  it('keeps an extension machine token to the requests its route names, without the loopback token', async () => {
    const seen: string[] = [];
    const ingest: BoardRoute = {
      name: 'ingest',
      pathPrefix: '/api/ingest/',
      endpoints: [],
      machineToken: {
        prefix: 'pjw_',
        allows: (method, pathname) => method === 'POST' && pathname === '/api/ingest/in',
      },
      handle: async (method, pathname, req, res) => {
        seen.push(`${method} ${pathname} ${req.headers.authorization}`);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return true;
      },
    };
    const { port } = await startBoard({ routes: [ingest] });
    expect(
      (await request({ port, path: '/api/ingest/in', method: 'POST', headers: bearer('pjw_secret') })).status,
    ).toBe(200);
    const elsewhere = await request({ port, path: SNAPSHOT, headers: bearer('pjw_secret') });
    expect(elsewhere.status).toBe(403);
    expect(elsewhere.body).toContain('machine_token_not_allowed');
    expect(seen).toEqual(['POST /api/ingest/in Bearer pjw_secret']);
  });
});

describe('agent panel credentials', () => {
  it('lets a read credential read without the loopback token but not write, and audits both', async () => {
    const { port, audits } = await startBoard();
    const { secret, credential } = issueAgentCredential(file, { name: 'reader', scope: 'read', createdBy: 'test' });

    const read = await request({ port, path: SNAPSHOT, headers: bearer(secret) });
    expect(read.status).toBe(200);
    const write = await request({ port, path: '/api/echo/write', method: 'POST', headers: bearer(secret) });
    expect(write.status).toBe(403);
    expect(write.body).toContain('agent_credential_read_only');
    await settled();

    expect(
      audits.map((row) => ({
        actorKind: row.actorKind,
        actorId: row.actorId,
        status: row.status,
        targetPath: row.targetPath,
        metadata: row.metadata,
      })),
    ).toEqual([
      {
        actorKind: 'agent',
        actorId: 'agent:reader',
        status: 'succeeded',
        targetPath: SNAPSHOT,
        metadata: { credentialId: credential.id, scope: 'read', method: 'GET', status: 200 },
      },
      {
        actorKind: 'agent',
        actorId: 'agent:reader',
        status: 'rejected',
        targetPath: '/api/echo/write',
        metadata: { credentialId: credential.id, scope: 'read', method: 'POST', status: 403 },
      },
    ]);
    expect(JSON.stringify(audits)).not.toContain(secret);
  });

  it('lets a write credential write, attributed to the agent and marked as a Bearer request', async () => {
    const { port, contexts } = await startBoard();
    const { secret } = issueAgentCredential(file, { name: 'operator-bot', scope: 'write', createdBy: 'test' });
    const res = await request({ port, path: '/api/echo/write', method: 'POST', headers: bearer(secret) });
    expect(res.status).toBe(200);
    expect(contexts.map((context) => ({ actorId: context.actorId, bearer: context.bearer }))).toEqual([
      { actorId: 'agent:operator-bot', bearer: true },
    ]);
  });

  it('refuses a revoked credential on the next request, and revoke-all stops every credential', async () => {
    const { port, audits } = await startBoard();
    const one = issueAgentCredential(file, { name: 'one', scope: 'read', createdBy: 'test' });
    const two = issueAgentCredential(file, { name: 'two', scope: 'write', createdBy: 'test' });
    expect((await request({ port, path: SNAPSHOT, headers: bearer(one.secret) })).status).toBe(200);

    revokeAgentCredential(file, one.credential.id);
    const revoked = await request({ port, path: SNAPSHOT, headers: bearer(one.secret) });
    expect(revoked.status).toBe(401);
    expect(revoked.body).toContain('agent_credential_revoked');
    expect((await request({ port, path: SNAPSHOT, headers: bearer(two.secret) })).status).toBe(200);

    expect(revokeAllAgentCredentials(file).map((credential) => credential.name)).toEqual(['two']);
    expect((await request({ port, path: SNAPSHOT, headers: bearer(two.secret) })).status).toBe(401);
    expect((await request({ port, path: SNAPSHOT, headers: { 'x-nanoclaw-loopback-token': TOKEN } })).status).toBe(200);
    await settled();
    expect(audits.filter((row) => row.status === 'rejected').map((row) => row.actorId)).toEqual([
      'agent:one',
      'agent:two',
    ]);
  });

  it('refuses every agent credential when the switch is off, and keeps the browser panel working', async () => {
    const { port } = await startBoard({ enabled: false });
    const { secret } = issueAgentCredential(file, { name: 'reader', scope: 'read', createdBy: 'test' });
    const res = await request({ port, path: SNAPSHOT, headers: bearer(secret) });
    expect(res.status).toBe(403);
    expect(res.body).toContain('agent_credentials_disabled');
    expect((await request({ port, path: SNAPSHOT, headers: { 'x-nanoclaw-loopback-token': TOKEN } })).status).toBe(200);
  });

  it('keeps sign-in, device management, server login and the public access switch to people', async () => {
    const { port } = await startBoard();
    const { secret } = issueAgentCredential(file, { name: 'operator-bot', scope: 'write', createdBy: 'test' });
    for (const [method, target] of [
      ['GET', '/api/auth/session'],
      ['POST', '/api/auth/passkeys/enroll-link'],
      ['GET', '/api/server-login'],
      ['POST', PUBLIC_ACCESS_PATH],
    ] as const) {
      const res = await request({ port, path: target, method, headers: bearer(secret) });
      expect({ target, status: res.status, body: res.body }).toEqual({
        target,
        status: 403,
        body: JSON.stringify({ error: 'agent_credential_not_allowed' }),
      });
    }
  });

  it('records requests in the central audit log, where list and audit read the last use', async () => {
    const { port } = await startBoard({ centralAudit: true });
    const { secret, credential } = issueAgentCredential(file, { name: 'reader', scope: 'read', createdBy: 'test' });
    expect(credential.lastUsedAt).toBeNull();
    expect((await request({ port, path: `${SNAPSHOT}?q=private`, headers: bearer(secret) })).status).toBe(200);
    await settled();

    const rows = agentCredentialAudit(file, credential.id);
    expect(rows).toEqual([
      { at: expect.any(String), status: 'succeeded', method: 'GET', path: SNAPSHOT, httpStatus: 200 },
    ]);
    expect(listAgentCredentials(file)[0]!.lastUsedAt).toBe(rows[0]!.at);
  });
});
