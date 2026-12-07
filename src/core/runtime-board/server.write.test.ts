import { closeDb } from '../../shared/db/connection.js';
import { createAgentGroup, getAgentGroup } from '../../shared/db/agent-groups.js';
import { createDefaultWriteBackends } from './write-backends.js';
import { ProductError } from '../../shared/i18n/product-errors.js';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { startRuntimeBoardServer, type RuntimeBoardServer } from './server.js';
import type { RecordAuditEventInput } from '../../shared/db/audit-events.js';
import type { RuntimeBoardWriteBackends, WriteOpReceipt } from './write-routes.js';
import { DashboardAuthGateway } from '../../shared/dashboard-auth/gateway.js';
import type { PasskeyAuthenticator } from '../../shared/dashboard-auth/passkey.js';
import type { BoardRoute } from '../../shared/contracts/host-service.js';
import { chronicleCheckWriteRoute } from '../../extensions/chronicle/panel/check-write-routes.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const LOOPBACK = 'fixed-loopback-token';
const PUBLIC_HOST = 'nano.example.test';
const PUBLIC_ORIGIN = `https://${PUBLIC_HOST}`;
const SECRET = crypto.randomBytes(32);
const loop = { 'x-nanoclaw-loopback-token': LOOPBACK };

const servers: RuntimeBoardServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

function fakePasskeys(registered: boolean): PasskeyAuthenticator {
  const unused = () => {
    throw new Error('passkey ceremony is not exercised by write-plane tests');
  };
  return {
    origin: PUBLIC_ORIGIN,
    hasPasskeys: () => registered,
    loginOptions: unused,
    verifyLogin: unused,
    registrationOptions: unused,
    verifyRegistration: unused,
    issueEnrollmentLink: unused,
    list: () => [],
    syncState: () => {
      throw new Error('not used');
    },
    rename: unused,
    remove: unused,
  };
}

function fakeBackends(over: Partial<RuntimeBoardWriteBackends> = {}): RuntimeBoardWriteBackends {
  return {
    cancelDelivery: vi.fn(async () => ({ sessionFound: true })),
    retryDeliveryNow: vi.fn(async () => ({ sessionFound: true, touched: true })),
    acceptSuggestedJob: vi.fn(async () => ({ sessionFound: true })),
    dismissSuggestedJob: vi.fn(async () => ({ sessionFound: true })),
    runBackup: vi.fn(() => ({ ok: true, severity: 'pass', reason: 'backed up' })),
    getBackupStatus: vi.fn(() => ({ backups: [] })),
    getSpawnPauseState: vi.fn(() => ({
      paused: false,
      reason: null,
      actorKind: 'system',
      actorId: null,
      updatedAt: '2026-07-03T00:00:00.000Z',
    })),
    setSpawnPause: vi.fn((paused: boolean, actorId: string, reason: string | null) => ({
      paused,
      reason,
      actorKind: 'user',
      actorId,
      updatedAt: '2026-07-03T01:00:00.000Z',
    })),
    stopContainer: vi.fn(async () => ({ sessionFound: true, stopped: true })),
    cancelCurrentTask: vi.fn(async () => ({ sessionFound: true, current: true, cancelled: true })),
    rebuildGroupContainers: vi.fn(async () => ({ groupFound: true, stoppedCount: 2 })),
    loadGroupConfig: vi.fn(() => null),
    saveGroupConfig: vi.fn(() => undefined),
    createAgentViaWizard: vi.fn(() => ({ created: true, agentGroupId: 'ag-new' })),
    loadGroupForDelete: vi.fn(() => null),
    deleteAgentGroupCascade: vi.fn(() => undefined),
    deleteWidget: vi.fn(() => ({ widgetFound: true, alreadyDeleted: false, title: 'CPU chart' })),
    setGroupArchived: vi.fn(() => ({ groupFound: true, archivedAt: '2026-08-02T00:00:00.000Z' })),
    setIssueAck: vi.fn(() => ({ until: '2026-08-10T00:00:00.000Z', reason: null })),
    ...over,
  };
}

async function startBoard(opts: {
  backends?: RuntimeBoardWriteBackends;
  audit?: RecordAuditEventInput[];
  passkeyRegistered?: boolean;
  route?: BoardRoute;
  receipts?: WriteOpReceipt[];
}): Promise<{ port: number; publicPort: number; session: Record<string, string>; anonymous: Record<string, string> }> {
  const webDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-write-web-'));
  fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><html><head></head><body>board</body></html>');
  const registered = opts.passkeyRegistered ?? true;
  const gateway = new DashboardAuthGateway({ secret: SECRET, isConfigured: () => registered, recordAudit: () => {} });
  const board = await startRuntimeBoardServer({
    host: '127.0.0.1',
    port: 0,
    webDistDir,
    loopbackToken: LOOPBACK,
    localBrowserAuth: 'legacy',
    extensionRoutes: opts.route ? [opts.route] : undefined,
    publicListener: { origin: new URL(PUBLIC_ORIGIN), port: 0, gateway, passkeys: fakePasskeys(registered) },
    runtimeBoardWrite: opts.backends
      ? {
          backends: opts.backends,
          recordAudit: opts.audit ? (input) => opts.audit!.push(input) : () => {},
          publishReceipt: (receipt) => {
            opts.receipts?.push(receipt);
          },
        }
      : undefined,
  });
  servers.push(board);
  const anonymous = { host: PUBLIC_HOST, origin: PUBLIC_ORIGIN };
  const cookie = gateway
    .startSession('operator')
    .setCookies.map((c) => c.split(';')[0])
    .join('; ');
  return {
    port: Number(new URL(board.url).port),
    publicPort: Number(new URL(board.publicListenerUrl!).port),
    session: { ...anonymous, cookie },
    anonymous,
  };
}

function rawRequest(opts: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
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
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function expectAuditLifecycle(audit: RecordAuditEventInput[], terminal: Partial<RecordAuditEventInput>): void {
  expect(audit).toHaveLength(2);
  expect(audit[0]).toMatchObject({ ...terminal, status: 'requested' });
  expect(audit[1]).toMatchObject({ ...terminal, status: terminal.status ?? 'succeeded' });
  expect(audit[0].operationId).toBeTruthy();
  expect(audit[1].operationId).toBe(audit[0].operationId);
}

const WRITE_PATHS = [
  '/api/runtime-board/sessions/s1/delivery/m1/cancel',
  '/api/runtime-board/sessions/s1/delivery/m1/retry-now',
  '/api/runtime-board/sessions/s1/suggested-jobs/sug-1/accept',
  '/api/runtime-board/sessions/s1/suggested-jobs/sug-1/dismiss',
  '/api/runtime-board/backup',
  '/api/runtime-board/spawn-pause',
  '/api/runtime-board/sessions/s1/stop-container',
  '/api/runtime-board/groups/g1/rebuild',
];

it('fronts Chronicle decisions with the same local token and public passkey boundaries', async () => {
  const apply = vi.fn(async () => ({ ok: true as const, stdout: '{}', durationMs: 0 }));
  const route = chronicleCheckWriteRoute({ apply, recheck: () => 0 });
  const audit: RecordAuditEventInput[] = [];
  const board = await startBoard({ backends: fakeBackends(), audit, route });
  const path = '/api/chronicle/check-actions/issues/1/undo-answer';
  const body = JSON.stringify({ opId: 'gate-op-1', actor: 'forged' });
  expect((await rawRequest({ port: board.port, path, method: 'POST', body })).status).toBe(403);
  expect(
    (await rawRequest({ port: board.publicPort, path, method: 'POST', headers: board.anonymous, body })).status,
  ).toBe(401);
  expect(apply).not.toHaveBeenCalled();
  expect((await rawRequest({ port: board.port, path, method: 'POST', headers: loop, body })).status).toBe(200);
  expect(apply).toHaveBeenCalledWith(expect.objectContaining({ actor: 'panel:local-operator' }));
  expect(audit.at(-1)).toMatchObject({ actorId: 'local-operator', status: 'succeeded' });
});

describe('runtime board write plane — server integration', () => {
  it.each(WRITE_PATHS)('401s %s on the public listener without a passkey session', async (writePath) => {
    const backends = fakeBackends();
    const { publicPort, anonymous } = await startBoard({ backends });
    const res = await rawRequest({ port: publicPort, path: writePath, method: 'POST', headers: { ...anonymous } });
    expect(res.status).toBe(401);
    expect(res.body).toContain('unauthenticated');
    expect(backends.retryDeliveryNow).not.toHaveBeenCalled();
  });

  it('fails closed with 503 on the public listener while no passkey is registered', async () => {
    const { publicPort, session } = await startBoard({ backends: fakeBackends(), passkeyRegistered: false });
    const res = await rawRequest({
      port: publicPort,
      path: '/api/runtime-board/sessions/s1/delivery/m1/retry-now',
      method: 'POST',
      headers: { ...session },
    });
    expect(res.status).toBe(503);
    expect(res.body).toContain('dashboard_passkey_not_configured');
  });

  it('executes and audits a loopback write without an interactive login', async () => {
    const audit: RecordAuditEventInput[] = [];
    const backends = fakeBackends();
    const { port } = await startBoard({ backends, audit });
    const res = await rawRequest({
      port,
      path: '/api/runtime-board/sessions/sess-local/delivery/msg-local/retry-now',
      method: 'POST',
      headers: { ...loop },
    });

    expect(res.status).toBe(200);
    expect(backends.retryDeliveryNow).toHaveBeenCalledWith('sess-local', 'msg-local');
    expectAuditLifecycle(audit, {
      actorKind: 'user',
      actorId: 'local-operator',
      action: 'runtime_board.delivery.retry_now',
      targetId: 'msg-local',
      sessionId: 'sess-local',
    });
  });

  it('executes a retry-now for a passkey-session caller and audits actor_kind=user', async () => {
    const audit: RecordAuditEventInput[] = [];
    const backends = fakeBackends();
    const { publicPort: port, session } = await startBoard({ backends, audit });
    const res = await rawRequest({
      port,
      path: '/api/runtime-board/sessions/sess-42/delivery/msg-7/retry-now',
      method: 'POST',
      headers: { ...session },
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      ok: true,
      retried: true,
      summary: 'Reset retry time for delivery msg-7 in session sess-42.',
      summaryMessage: {
        key: 'operation.result.deliveryRetry',
        params: { session: 'sess-42', message: 'msg-7' },
      },
    });
    expect(backends.retryDeliveryNow).toHaveBeenCalledWith('sess-42', 'msg-7');

    expectAuditLifecycle(audit, {
      actorKind: 'user',
      actorId: 'operator',
      action: 'runtime_board.delivery.retry_now',
      targetId: 'msg-7',
      sessionId: 'sess-42',
    });
  });

  it('runs a confirmed backup for an authenticated caller', async () => {
    const audit: RecordAuditEventInput[] = [];
    const backends = fakeBackends();
    const { publicPort: port, session } = await startBoard({ backends, audit });
    const res = await rawRequest({
      port,
      path: '/api/runtime-board/backup',
      method: 'POST',
      headers: { ...session, 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ ok: true, severity: 'pass' });
    expect(backends.runBackup).toHaveBeenCalledTimes(1);
    expectAuditLifecycle(audit, { action: 'runtime_board.backup', status: 'succeeded' });
  });

  it('flips global spawn-pause for a passkey-session caller and audits actor_kind=user', async () => {
    const audit: RecordAuditEventInput[] = [];
    const backends = fakeBackends();
    const { publicPort: port, session } = await startBoard({ backends, audit });
    const res = await rawRequest({
      port,
      path: '/api/runtime-board/spawn-pause',
      method: 'POST',
      headers: { ...session, 'content-type': 'application/json' },
      body: JSON.stringify({ on: true, reason: 'incident-42' }),
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ ok: true, paused: true, reason: 'incident-42' });
    expect(backends.setSpawnPause).toHaveBeenCalledWith(true, 'operator', 'incident-42');
    expectAuditLifecycle(audit, {
      actorKind: 'user',
      actorId: 'operator',
      action: 'runtime_board.spawn_pause.set',
      targetKind: 'spawn_pause',
    });
  });

  it('serves GET spawn-pause status to an authenticated caller (no audit)', async () => {
    const audit: RecordAuditEventInput[] = [];
    const backends = fakeBackends({
      getSpawnPauseState: vi.fn(() => ({
        paused: true,
        reason: 'incident-42',
        actorKind: 'user',
        actorId: 'operator',
        updatedAt: '2026-07-03T02:00:00.000Z',
      })),
    });
    const { publicPort: port, session } = await startBoard({ backends, audit });
    const res = await rawRequest({ port, path: '/api/runtime-board/spawn-pause', headers: { ...session } });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ ok: true, paused: true, reason: 'incident-42' });
    expect(audit).toHaveLength(0);
  });

  it('stops a session container for an authenticated caller and audits actor_kind=user', async () => {
    const audit: RecordAuditEventInput[] = [];
    const backends = fakeBackends();
    const { publicPort: port, session } = await startBoard({ backends, audit });
    const res = await rawRequest({
      port,
      path: '/api/runtime-board/sessions/sess-42/stop-container',
      method: 'POST',
      headers: { ...session, 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      ok: true,
      stopped: true,
      summary: 'Stopped the live container for session sess-42.',
      summaryMessage: {
        key: 'operation.result.stopContainer',
        params: { session: 'sess-42' },
      },
    });
    expect(backends.stopContainer).toHaveBeenCalledWith('sess-42', expect.any(String));
    expectAuditLifecycle(audit, {
      actorKind: 'user',
      actorId: 'operator',
      action: 'runtime_board.session.stop_container',
      targetKind: 'session',
      targetId: 'sess-42',
      sessionId: 'sess-42',
    });
  });

  it('rebuilds a group by stopping its live containers and audits actor_kind=user', async () => {
    const audit: RecordAuditEventInput[] = [];
    const backends = fakeBackends();
    const { publicPort: port, session } = await startBoard({ backends, audit });
    const res = await rawRequest({
      port,
      path: '/api/runtime-board/groups/g1/rebuild',
      method: 'POST',
      headers: { ...session, 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      ok: true,
      stoppedCount: 2,
      summary:
        'Rebuilt group g1: stopped 2 running container(s); each respawns with the saved config on next activity.',
      summaryMessage: {
        key: 'operation.result.groupRebuild',
        params: { group: 'g1', count: 2 },
      },
    });
    expect(backends.rebuildGroupContainers).toHaveBeenCalledWith('g1', expect.any(String));
    expectAuditLifecycle(audit, {
      actorKind: 'user',
      actorId: 'operator',
      action: 'runtime_board.group.rebuild',
      targetKind: 'agent_group',
      targetId: 'g1',
    });
  });

  it('serves GET backup/status to an authenticated caller', async () => {
    const backends = fakeBackends({
      getBackupStatus: vi.fn(() => ({
        backups: [
          { name: 'nanoclaw-backup-20260702-120000.tar.gz', sizeBytes: 2048, createdAt: '2026-07-02T12:00:00.000Z' },
        ],
      })),
    });
    const { publicPort: port, session } = await startBoard({ backends });
    const res = await rawRequest({ port, path: '/api/runtime-board/backup/status', headers: { ...session } });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ ok: true, backups: [{ sizeBytes: 2048 }] });
  });
});

it('transports the structured cancellation timeout through the real loopback listener', async () => {
  const error = new ProductError('task_cancel_confirm_timeout', {});
  const backends = fakeBackends();
  vi.mocked(backends.cancelCurrentTask).mockRejectedValue(error);
  const audit: RecordAuditEventInput[] = [];
  const { port } = await startBoard({ backends, audit });
  const request = {
    port,
    path: '/api/runtime-board/sessions/session-test/tasks/task-test/cancel-current',
    method: 'POST',
    headers: { ...loop, 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: true, opId: 'http-timeout-test' }),
  };
  const result = await rawRequest(request);
  expect(result.status).toBe(500);
  expect(JSON.parse(result.body)).toEqual({
    ok: false,
    error: error.message,
    errorCode: error.failure.code,
    errorMessage: error.failure.message,
  });
  expect(audit[1]).toMatchObject({
    status: 'failed',
    metadata: { errorCode: error.failure.code, errorMessage: error.failure.message },
  });
  expect(await rawRequest(request)).toEqual(result);
  expect(backends.cancelCurrentTask).toHaveBeenCalledTimes(1);
  expect(audit).toHaveLength(2);
});

describe('group actions through real HTTP and synthetic database', () => {
  it('carries a real cascade rollback through HTTP, audit, receipts and opId replay, then deletes on a new operation', async () => {
    const db = initMigratedTestDb();
    try {
      const ts = '2026-01-01T00:00:00.000Z';
      createAgentGroup({
        id: 'group-demo',
        name: 'Demo 組 <alpha>',
        folder: 'demo_folder',
        created_at: ts,
      });
      db.prepare(
        'INSERT INTO logical_channels (id, name, kind, agent_group_id, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run('demo-channel', 'demo', 'front', 'group-demo', ts);
      db.prepare(
        'INSERT INTO sessions (id, agent_group_id, logical_channel_id, status, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run('demo-session', 'group-demo', 'demo-channel', 'active', ts);
      db.exec('CREATE TABLE _group_delete_blocker (agent_group_id TEXT REFERENCES agent_groups(id))');
      db.prepare('INSERT INTO _group_delete_blocker VALUES (?)').run('group-demo');
      const actual = createDefaultWriteBackends();
      const cascade = vi.fn(actual.deleteAgentGroupCascade);
      const audit: RecordAuditEventInput[] = [];
      const receipts: WriteOpReceipt[] = [];
      const { port } = await startBoard({
        backends: fakeBackends({ loadGroupForDelete: actual.loadGroupForDelete, deleteAgentGroupCascade: cascade }),
        audit,
        receipts,
      });
      const post = (body: object) =>
        rawRequest({
          port,
          path: '/api/runtime-board/groups/group-demo/delete',
          method: 'POST',
          headers: loop,
          body: JSON.stringify(body),
        });
      const probe = JSON.parse((await post({ opId: 'delete-db-1' })).body);
      expect(probe).toMatchObject({
        requiresConfirm: true,
        summaryMessage: {
          key: 'groups.deleteConfirmSummary',
          params: { name: 'Demo 組 <alpha>', folder: 'demo_folder', sessions: 1, logicalChannels: 1, members: 0 },
        },
      });
      expect(audit).toHaveLength(0);
      const failed = await post({ opId: 'delete-db-1', confirm: true });
      expect(failed.status).toBe(500);
      expect(JSON.parse(failed.body)).toMatchObject({
        errorCode: 'group_delete_failed',
        errorMessage: { key: 'productError.groupDeleteFailed', params: { group: 'group-demo' } },
      });
      expect(failed.body).not.toContain('FOREIGN KEY');
      expect(getAgentGroup('group-demo')).toBeDefined();
      expect(db.prepare('SELECT id FROM sessions WHERE id = ?').get('demo-session')).toBeDefined();
      expect(db.prepare('SELECT id FROM logical_channels WHERE id = ?').get('demo-channel')).toBeDefined();
      expectAuditLifecycle(audit, {
        action: 'runtime_board.agent_group.delete',
        targetId: 'group-demo',
        status: 'failed',
      });
      expect(audit[1].metadata).toMatchObject({
        group: { id: 'group-demo', name: 'Demo 組 <alpha>' },
        dependencies: { sessions: 1, logicalChannels: 1 },
        deletionScopeMessage: probe.summaryMessage,
        errorCode: 'group_delete_failed',
      });
      expect(receipts).toEqual([
        expect.objectContaining({ status: 'failed', opId: 'delete-db-1', errorCode: 'group_delete_failed' }),
      ]);
      expect(await post({ opId: 'delete-db-1', confirm: true })).toEqual(failed);
      expect(cascade).toHaveBeenCalledTimes(1);
      db.exec('DROP TABLE _group_delete_blocker');
      const success = await post({ opId: 'delete-db-2', confirm: true });
      expect(success.status).toBe(200);
      expect(JSON.parse(success.body)).toMatchObject({
        ok: true,
        deleted: true,
        summaryMessage: { key: 'groups.deleteSucceeded', params: { name: 'Demo 組 <alpha>', folder: 'demo_folder' } },
      });
      expect(getAgentGroup('group-demo')).toBeUndefined();
      expect(await post({ opId: 'delete-db-2', confirm: true })).toEqual(success);
      expect(await post({ opId: 'delete-db-1', confirm: true })).toEqual(failed);
      expect(cascade).toHaveBeenCalledTimes(2);
      expect(receipts).toHaveLength(2);
    } finally {
      closeDb();
    }
  });

  it('preserves real archive and restore writes, typed 400/404, SQL failures and replay', async () => {
    const db = initMigratedTestDb();
    try {
      createAgentGroup({
        id: 'archive-demo',
        name: 'Archive Demo',
        folder: 'archive_demo',
        created_at: '2026-01-01T00:00:00.000Z',
      });
      const actual = createDefaultWriteBackends();
      const archive = vi.fn(actual.setGroupArchived);
      const audit: RecordAuditEventInput[] = [];
      const receipts: WriteOpReceipt[] = [];
      const { port } = await startBoard({ backends: fakeBackends({ setGroupArchived: archive }), audit, receipts });
      const post = (group: string, body: object) =>
        rawRequest({
          port,
          path: `/api/runtime-board/groups/${group}/archive`,
          method: 'POST',
          headers: loop,
          body: JSON.stringify(body),
        });
      const invalid = await post('archive-demo', { archived: 'true', opId: 'archive-invalid' });
      expect(invalid.status).toBe(400);
      expect(JSON.parse(invalid.body).errorCode).toBe('group_archive_invalid');
      expect(archive).not.toHaveBeenCalled();
      const missing = await post('missing-demo', { archived: true, opId: 'archive-missing' });
      expect(missing.status).toBe(404);
      expect(JSON.parse(missing.body)).toMatchObject({
        error: 'group_not_found',
        errorCode: 'group_not_found',
        errorMessage: { params: { group: 'missing-demo' } },
      });
      for (const archived of [true, false]) {
        db.exec(
          "CREATE TRIGGER _archive_failure BEFORE UPDATE OF archived_at ON agent_groups BEGIN SELECT RAISE(ABORT, 'synthetic private SQL detail'); END",
        );
        const opId = archived ? 'archive-fail' : 'restore-fail';
        const failed = await post('archive-demo', { archived, opId });
        expect(failed.status).toBe(500);
        const code = archived ? 'group_archive_failed' : 'group_unarchive_failed';
        expect(JSON.parse(failed.body).errorCode).toBe(code);
        expect(failed.body).not.toContain('synthetic private');
        expect(audit.at(-1)?.metadata).toMatchObject({ errorCode: code });
        expect(receipts.at(-1)).toMatchObject({ errorCode: code, opId });
        expect(await post('archive-demo', { archived, opId })).toEqual(failed);
        db.exec('DROP TRIGGER _archive_failure');
        const saved = await post('archive-demo', { archived, opId: `${opId}-new` });
        expect(saved.status).toBe(200);
        const body = JSON.parse(saved.body);
        expect(body).toMatchObject({
          ok: true,
          archived,
          summaryMessage: {
            key: archived ? 'groups.archiveSucceeded' : 'groups.unarchiveSucceeded',
            params: { group: 'archive-demo' },
          },
        });
        expect(getAgentGroup('archive-demo')?.archived_at).toBe(body.archivedAt);
        expect(archived ? typeof body.archivedAt === 'string' : body.archivedAt === null).toBe(true);
        expect(await post('archive-demo', { archived, opId: `${opId}-new` })).toEqual(saved);
      }
      expect(archive).toHaveBeenCalledTimes(5);
      expect(audit.map((row) => row.status)).toEqual([
        'requested',
        'failed',
        'requested',
        'failed',
        'requested',
        'failed',
        'requested',
        'succeeded',
        'requested',
        'failed',
        'requested',
        'succeeded',
      ]);
      expect(receipts).toHaveLength(6);
    } finally {
      closeDb();
    }
  });
});
