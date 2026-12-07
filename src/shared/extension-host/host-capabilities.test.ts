import Database from 'better-sqlite3';
import { seedGroupConfig } from '../groups-host/group-config-test-support.js';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../config.js', async () => {
  const actual = await vi.importActual('../config.js');
  return { ...actual, DATA_DIR: `/tmp/nanoclaw-host-capabilities-test-${process.pid}` };
});

import { closeDb } from '../db/index.js';
import { createAgentGroup } from '../db/agent-groups.js';
import { createLogicalChannel } from '../db/logical-channels.js';
import { createMessagingGroup } from '../db/messaging-groups.js';
import { getSession, updateSession } from '../db/sessions.js';
import { getDb } from '../db/connection.js';
import { markDelivered } from '../db/session-db.js';
import { createUser } from '../../core/permissions/db/users.js';
import { upsertUserDm } from '../../core/permissions/db/user-dms.js';
import {
  hostOutboundPendingDir,
  inboundDbPath,
  openInboundDb,
  outboundDbPath,
  sessionDir,
} from '../../core/session/session-manager.js';
import { createHostCapabilities, extractUserIdFromContent } from './host-capabilities.js';
import { initMigratedTestDb } from '../db/__tests__/migrated-test-db.js';

const TEST_DIR = `/tmp/nanoclaw-host-capabilities-test-${process.pid}`;
const GROUP = 'cap_group';

function readTasks(sessionId: string) {
  const db = new Database(inboundDbPath(GROUP, sessionId), { readonly: true });
  try {
    return db
      .prepare(
        "SELECT id, series_id, status, recurrence, platform_id, channel_type, thread_id, content FROM messages_in WHERE kind = 'task' ORDER BY seq",
      )
      .all() as Array<Record<string, string | null>>;
  } finally {
    db.close();
  }
}

beforeEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initMigratedTestDb();
  createAgentGroup({
    id: GROUP,
    name: 'cap',
    folder: GROUP,
    created_at: '2026-09-26T00:00:00Z',
  });
});

afterEach(() => {
  closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('host capabilities: sessions', () => {
  it('resolves backend, isolated-run and logical-channel sessions idempotently', () => {
    const host = createHostCapabilities();
    const backend = host.sessions.resolve(GROUP, { kind: 'backend' });
    expect(backend.created).toBe(true);
    expect(host.sessions.resolve(GROUP, { kind: 'backend' })).toEqual({ sessionId: backend.sessionId, created: false });

    const run = host.sessions.resolve(GROUP, { kind: 'isolated-run', runKey: 'relation-slot-1' });
    expect(run.sessionId).not.toBe(backend.sessionId);
    expect(getSession(run.sessionId)?.thread_id).toBe('auditor:relation-slot-1');

    createMessagingGroup({
      id: 'mg-1',
      channel_type: 'telegram',
      platform_id: 'tg:1',
      name: 'chat',
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: '2026-09-26T00:00:00Z',
    });
    createLogicalChannel({
      id: 'lc-1',
      name: 'lc',
      kind: 'front',
      agent_group_id: GROUP,
      created_at: '2026-09-26T00:00:00Z',
    });
    const channel = host.sessions.resolve(GROUP, {
      kind: 'logical-channel',
      logicalChannelId: 'lc-1',
      messagingGroupId: 'mg-1',
      threadId: '42',
    });
    host.sessions.refreshRouting(GROUP, channel.sessionId);
    const db = openInboundDb(GROUP, channel.sessionId);
    try {
      expect(db.prepare('SELECT channel_type, platform_id, thread_id FROM session_routing').get()).toEqual({
        channel_type: 'telegram',
        platform_id: 'tg:1',
        thread_id: '42',
      });
    } finally {
      db.close();
    }
    expect(host.sessions.resolve(GROUP, { kind: 'session', sessionId: 'sess-x' })).toEqual({
      sessionId: 'sess-x',
      created: false,
    });
  });

  it('keeps extension state under the existing sessions layout', () => {
    expect(createHostCapabilities().state.dir(GROUP, '_auditor')).toBe(sessionDir(GROUP, '_auditor'));
  });
});

describe('host capabilities: agent.runTask', () => {
  it('writes standard content, routing and extra fields in a stable order', () => {
    const host = createHostCapabilities();
    const result = host.agent.runTask(GROUP, {
      session: { kind: 'backend' },
      id: 'task-a',
      prompt: 'do it',
      processAfter: '2026-09-26T01:00:00.000Z',
      recurrence: '0 */2 * * *',
      route: { platformId: 'tg:1', channelType: 'telegram', threadId: '7' },
      suppressResultText: true,
      extraContent: { requireReceipt: true },
      dedupe: 'none',
    });
    expect(result.created).toBe(true);
    expect(readTasks(result.sessionId)).toEqual([
      {
        id: 'task-a',
        series_id: 'task-a',
        status: 'pending',
        recurrence: '0 */2 * * *',
        platform_id: 'tg:1',
        channel_type: 'telegram',
        thread_id: '7',
        content: JSON.stringify({
          prompt: 'do it',
          script: null,
          suppress_result_text: true,
          requireReceipt: true,
        }),
      },
    ]);
  });

  it('dedupes by task id in any status', () => {
    const host = createHostCapabilities();
    const request = {
      session: { kind: 'isolated-run', runKey: 'r1' } as const,
      id: 'run-1',
      prompt: 'p',
      processAfter: '2026-09-26T01:00:00.000Z',
      suppressResultText: true,
      dedupe: 'task-id' as const,
    };
    const first = host.agent.runTask(GROUP, request);
    const db = openInboundDb(GROUP, first.sessionId);
    db.prepare("UPDATE messages_in SET status = 'completed' WHERE id = 'run-1'").run();
    db.close();
    expect(host.agent.runTask(GROUP, request)).toEqual({ sessionId: first.sessionId, taskId: 'run-1', created: false });
    expect(readTasks(first.sessionId)).toHaveLength(1);
  });

  it('dedupes a live series but lets a completed series row with another id through', () => {
    const host = createHostCapabilities();
    const base = {
      session: { kind: 'backend' } as const,
      prompt: 'p',
      processAfter: '2026-09-26T01:00:00.000Z',
      recurrence: '0 * * * *',
      dedupe: 'live-series' as const,
    };
    const seeded = host.agent.runTask(GROUP, { ...base, id: 'series-1' });
    expect(host.agent.runTask(GROUP, { ...base, id: 'series-1' }).created).toBe(false);
    const db = openInboundDb(GROUP, seeded.sessionId);
    db.prepare("UPDATE messages_in SET status = 'completed' WHERE id = 'series-1'").run();
    db.close();
    expect(host.agent.runTask(GROUP, { ...base, id: 'series-1' }).created).toBe(false);
  });

  it('returns the live occurrence for a repeated series seed, and the unique key absorbs an unchecked insert', () => {
    const host = createHostCapabilities();
    const base = {
      session: { kind: 'backend' } as const,
      prompt: 'p',
      processAfter: '2026-09-26T01:00:00.000Z',
      recurrence: '0 * * * *',
    };
    const seeded = host.agent.runTask(GROUP, { ...base, id: 'series-2', dedupe: 'live-series' });
    const db = openInboundDb(GROUP, seeded.sessionId);
    db.prepare("UPDATE messages_in SET status = 'completed' WHERE id = 'series-2'").run();
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, content, series_id)
       VALUES ('series-2@next', 1000, 'task', '2026-09-26T00:00:00Z', 'pending', '{}', 'series-2')`,
    ).run();
    db.close();
    expect(host.agent.runTask(GROUP, { ...base, id: 'series-2', dedupe: 'live-series' })).toEqual({
      sessionId: seeded.sessionId,
      taskId: 'series-2',
      created: false,
    });
    expect(host.agent.runTask(GROUP, { ...base, id: 'series-2', dedupe: 'none' }).created).toBe(false);
    expect(readTasks(seeded.sessionId).map((row) => row.id)).toEqual(['series-2', 'series-2@next']);
  });

  it('pins the route before the duplicate check', () => {
    const host = createHostCapabilities();
    const request = {
      session: { kind: 'isolated-run', runKey: 'relation-s' } as const,
      id: 'relation-audit-s',
      prompt: 'p',
      processAfter: '2026-09-26T01:00:00.000Z',
      dedupe: 'task-id' as const,
      pinRuntime: { runtimeRouteId: 'claude-session' },
    };
    const first = host.agent.runTask(GROUP, request);
    updateSession(first.sessionId, { runtime_route_id: 'primary' });
    expect(host.agent.runTask(GROUP, request).created).toBe(false);
    expect(getSession(first.sessionId)).toMatchObject({ runtime_route_id: 'claude-session' });
  });
});

describe('host capabilities: task maintenance and queries', () => {
  it('lists, revises with guards, cancels and retires task series', () => {
    const host = createHostCapabilities();
    const { sessionId } = host.agent.runTask(GROUP, {
      session: { kind: 'backend' },
      id: 's1',
      prompt: 'old',
      processAfter: '2026-09-26T01:00:00.000Z',
      recurrence: '0 * * * *',
      dedupe: 'none',
    });
    const [row] = host.sessions.query.listTasks(GROUP, sessionId, { seriesOrId: 's1', statuses: ['pending'] });
    expect(row).toMatchObject({ id: 's1', seriesId: 's1', status: 'pending', recurrence: '0 * * * *' });
    expect(host.sessions.query.listTasks(GROUP, sessionId, { recurrence: '5 * * * *' })).toEqual([]);

    expect(host.agent.reviseTask(GROUP, sessionId, 's1', 'new', { expectedContent: 'stale' })).toBe(false);
    expect(
      host.agent.reviseTask(GROUP, sessionId, 's1', 'new', { expectedContent: row.content, statuses: ['pending'] }),
    ).toBe(true);
    expect(host.sessions.query.listTasks(GROUP, sessionId, { hasSeries: true })[0].content).toBe('new');

    expect(host.agent.cancelTask(GROUP, sessionId, 's1')).toBe(1);
    expect(readTasks(sessionId)[0]).toMatchObject({ status: 'completed', recurrence: null });

    host.agent.runTask(GROUP, {
      session: { kind: 'session', sessionId },
      id: 's2',
      prompt: 'p',
      processAfter: '2026-09-26T01:00:00.000Z',
      recurrence: '0 * * * *',
      dedupe: 'none',
    });
    const db = openInboundDb(GROUP, sessionId);
    db.prepare("UPDATE messages_in SET status = 'failed' WHERE id = 's2'").run();
    db.close();
    expect(host.agent.retireTaskSeries(GROUP, sessionId, 's2')).toBe(1);
    expect(readTasks(sessionId)[1]).toMatchObject({ id: 's2', status: 'failed', recurrence: null });
  });

  it('resolves the backend session next to an active isolated run and retires a series seeded into the run', () => {
    const host = createHostCapabilities();
    const stray = host.agent.runTask(GROUP, {
      session: { kind: 'isolated-run', runKey: 'member-review-a' },
      id: 'recurring',
      prompt: 'p',
      processAfter: '2026-09-26T01:00:00.000Z',
      recurrence: '0 * * * *',
      dedupe: 'live-series',
    });
    const backend = host.sessions.resolve(GROUP, { kind: 'backend' });
    expect(backend.created).toBe(true);
    expect(backend.sessionId).not.toBe(stray.sessionId);
    host.agent.runTask(GROUP, {
      session: { kind: 'session', sessionId: backend.sessionId },
      id: 'recurring',
      prompt: 'p',
      processAfter: '2026-09-26T01:00:00.000Z',
      recurrence: '0 * * * *',
      dedupe: 'live-series',
    });

    expect(host.agent.retireSeriesOutsideBackend(GROUP, 'recurring')).toBe(1);
    expect(readTasks(stray.sessionId)[0]).toMatchObject({ status: 'completed', recurrence: null });
    expect(readTasks(backend.sessionId)[0]).toMatchObject({ status: 'pending', recurrence: '0 * * * *' });
  });

  it('finds the first live task across active isolated runs in creation order', () => {
    seedGroupConfig(GROUP, {
      runtimeRoutes: {
        defaultRoute: 'primary',
        routes: { primary: { channel: 'codex-oauth', model: 'gpt-test' } },
      },
    });
    const host = createHostCapabilities();
    expect(host.sessions.query.firstLiveTaskInRuns(GROUP, 'relation-', 'relation-audit-')).toBeNull();
    const first = host.agent.runTask(GROUP, {
      session: { kind: 'isolated-run', runKey: 'relation-a' },
      id: 'relation-audit-a',
      prompt: 'p',
      processAfter: '2026-09-26T01:00:00.000Z',
      dedupe: 'task-id',
      pinRuntime: { runtimeRouteId: 'primary' },
    });
    host.agent.runTask(GROUP, {
      session: { kind: 'isolated-run', runKey: 'other-b' },
      id: 'relation-audit-b',
      prompt: 'p',
      processAfter: '2026-09-26T01:00:00.000Z',
      dedupe: 'task-id',
    });
    expect(host.sessions.query.firstLiveTaskInRuns(GROUP, 'relation-', 'relation-audit-')).toEqual({
      sessionId: first.sessionId,
      taskId: 'relation-audit-a',
      status: 'pending',
      provider: 'codex',
    });
    const db = openInboundDb(GROUP, first.sessionId);
    db.prepare("UPDATE messages_in SET status = 'completed'").run();
    db.close();
    expect(host.sessions.query.firstLiveTaskInRuns(GROUP, 'relation-', 'relation-audit-')).toBeNull();
  });
});

describe('host capabilities: messages and notify', () => {
  it('queues outbound, reads receipts and cancels only undelivered messages', () => {
    const host = createHostCapabilities();
    const { sessionId } = host.sessions.resolve(GROUP, { kind: 'backend' });
    host.messages.send(GROUP, sessionId, {
      id: 'out-1',
      kind: 'chat',
      platformId: 'tg:1',
      channelType: 'telegram',
      threadId: null,
      content: JSON.stringify({ text: 'hi' }),
    });
    expect(fs.readdirSync(hostOutboundPendingDir(GROUP, sessionId)).length).toBe(1);
    expect(host.messages.receipt(GROUP, sessionId, [])).toEqual([]);
    expect(host.messages.receipt(GROUP, sessionId, ['out-1'])).toEqual([]);

    const db = openInboundDb(GROUP, sessionId);
    markDelivered(db, 'out-1', 'p-1');
    db.close();
    const [receipt] = host.messages.receipt(GROUP, sessionId, ['out-1']);
    expect(receipt).toMatchObject({ messageId: 'out-1', status: 'delivered' });
    expect(receipt.platformMessageId).toBe('p-1');
    expect(receipt.deliveredAt).not.toBeNull();
    expect(host.messages.cancel(GROUP, sessionId, 'out-1', 'superseded')).toBe('already-delivered');
    expect(host.messages.cancel(GROUP, sessionId, 'out-2', 'superseded')).toBe('cancelled');
    expect(host.messages.receipt(GROUP, sessionId, ['out-2'])[0]).toMatchObject({ status: 'cancelled' });
  });

  it('writes attachments before the row and reports a message as queued until it settles', () => {
    const host = createHostCapabilities();
    const { sessionId } = host.sessions.resolve(GROUP, { kind: 'backend' });
    expect(host.messages.queued(GROUP, sessionId, 'out-files')).toBe(false);
    host.messages.send(GROUP, sessionId, {
      id: 'out-files',
      kind: 'chat',
      platformId: 'tg:1',
      channelType: 'telegram',
      threadId: null,
      content: JSON.stringify({ text: 'map', files: ['map.png'] }),
      files: [{ filename: 'map.png', data: Buffer.from('png') }],
    });
    expect(fs.readFileSync(`${sessionDir(GROUP, sessionId)}/outbox/out-files/map.png`, 'utf8')).toBe('png');
    const [queued] = fs.readdirSync(hostOutboundPendingDir(GROUP, sessionId));
    expect(
      JSON.parse(fs.readFileSync(`${hostOutboundPendingDir(GROUP, sessionId)}/${queued}`, 'utf8')),
    ).not.toHaveProperty('files');
    expect(host.messages.queued(GROUP, sessionId, 'out-files')).toBe(true);

    fs.rmSync(hostOutboundPendingDir(GROUP, sessionId), { recursive: true });
    expect(host.messages.queued(GROUP, sessionId, 'out-files')).toBe(false);
    const db = openInboundDb(GROUP, sessionId);
    markDelivered(db, 'out-files', 'p-9');
    db.close();
    expect(host.messages.queued(GROUP, sessionId, 'out-files')).toBe(true);
    host.messages.cancel(GROUP, sessionId, 'out-cancelled', 'superseded');
    expect(host.messages.queued(GROUP, sessionId, 'out-cancelled')).toBe(true);
  });

  it('resolves a cached user DM and authorizes it once as a group destination', async () => {
    const host = createHostCapabilities();
    expect(await host.messages.userDmRoute(GROUP, 'telegram:404', 'cap-dm')).toBeNull();
    createUser({ id: 'telegram:42', kind: 'telegram', display_name: 'Owner', created_at: '2026-09-26T00:00:00Z' });
    createMessagingGroup({
      id: 'mg-dm',
      channel_type: 'telegram',
      platform_id: 'telegram:42',
      name: 'Owner',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: '2026-09-26T00:00:00Z',
    });
    upsertUserDm({
      user_id: 'telegram:42',
      channel_type: 'telegram',
      messaging_group_id: 'mg-dm',
      resolved_at: '2026-09-26T00:00:00Z',
    });
    const route = await host.messages.userDmRoute(GROUP, 'telegram:42', 'cap-dm');
    expect(route).toEqual({ platformId: 'telegram:42', channelType: 'telegram', threadId: null });
    await host.messages.userDmRoute(GROUP, 'telegram:42', 'cap-dm');
    expect(
      getDb().prepare(`SELECT local_name, target_id FROM agent_destinations WHERE agent_group_id = ?`).all(GROUP),
    ).toEqual([{ local_name: expect.stringMatching(/^cap-dm-[0-9a-f]{10}$/), target_id: 'mg-dm' }]);
  });

  it('writes the message and wakes the session', async () => {
    const wake = vi.fn(async () => true);
    const host = createHostCapabilities({ wake });
    const { sessionId } = host.sessions.resolve(GROUP, { kind: 'backend' });
    await host.agent.notify(GROUP, sessionId, { id: 'in-1', kind: 'chat', content: JSON.stringify({ text: 'x' }) });
    const db = openInboundDb(GROUP, sessionId);
    try {
      expect(db.prepare("SELECT kind FROM messages_in WHERE id = 'in-1'").get()).toEqual({ kind: 'chat' });
    } finally {
      db.close();
    }
    expect(wake).toHaveBeenCalledWith(sessionId, 'in-1');
    await expect(
      createHostCapabilities().agent.notify(GROUP, sessionId, { id: 'in-2', kind: 'chat', content: '{}' }),
    ).rejects.toThrow(/wake is not configured/);
  });

  it('writes the message without waking when told not to', async () => {
    const wake = vi.fn(async () => true);
    const host = createHostCapabilities({ wake });
    const { sessionId } = host.sessions.resolve(GROUP, { kind: 'backend' });
    await host.agent.notify(GROUP, sessionId, { id: 'in-3', kind: 'chat', content: '{}' }, { wake: false });
    const db = openInboundDb(GROUP, sessionId);
    try {
      expect(db.prepare("SELECT kind FROM messages_in WHERE id = 'in-3'").get()).toEqual({ kind: 'chat' });
    } finally {
      db.close();
    }
    expect(wake).not.toHaveBeenCalled();
    await expect(
      createHostCapabilities().agent.notify(
        GROUP,
        sessionId,
        { id: 'in-4', kind: 'chat', content: '{}' },
        { wake: false },
      ),
    ).resolves.toEqual({ messageId: 'in-4', created: true });
  });

  it('treats the notify message id as a request id: a repeat keeps the row and wakes nothing', async () => {
    const wake = vi.fn(async () => true);
    const onWritten = vi.fn();
    const host = createHostCapabilities({ wake });
    const { sessionId } = host.sessions.resolve(GROUP, { kind: 'backend' });
    const message = { id: 'button-token-1', kind: 'chat', content: JSON.stringify({ text: 'first' }) };
    await expect(host.agent.notify(GROUP, sessionId, message, { onWritten })).resolves.toEqual({
      messageId: 'button-token-1',
      created: true,
    });
    await expect(
      host.agent.notify(GROUP, sessionId, { ...message, content: JSON.stringify({ text: 'second' }) }, { onWritten }),
    ).resolves.toEqual({ messageId: 'button-token-1', created: false });
    expect(wake).toHaveBeenCalledTimes(1);
    expect(onWritten).toHaveBeenCalledTimes(1);
    const db = openInboundDb(GROUP, sessionId);
    try {
      expect(db.prepare("SELECT content FROM messages_in WHERE id = 'button-token-1'").all()).toEqual([
        { content: JSON.stringify({ text: 'first' }) },
      ]);
    } finally {
      db.close();
    }
  });

  it('queues a Host message id at most once, also after it settled', () => {
    const host = createHostCapabilities();
    const { sessionId } = host.sessions.resolve(GROUP, { kind: 'backend' });
    const message = {
      id: 'once-1',
      kind: 'chat',
      platformId: 'tg:1',
      channelType: 'telegram',
      threadId: null,
      content: JSON.stringify({ text: 'hi' }),
    };
    expect(host.messages.send(GROUP, sessionId, message)).toEqual({ messageId: 'once-1', created: true });
    expect(host.messages.send(GROUP, sessionId, message)).toEqual({ messageId: 'once-1', created: false });
    expect(fs.readdirSync(hostOutboundPendingDir(GROUP, sessionId))).toHaveLength(1);
    fs.rmSync(hostOutboundPendingDir(GROUP, sessionId), { recursive: true });
    const db = openInboundDb(GROUP, sessionId);
    markDelivered(db, 'once-1', 'p-1');
    db.close();
    expect(host.messages.send(GROUP, sessionId, message).created).toBe(false);
    expect(fs.existsSync(hostOutboundPendingDir(GROUP, sessionId))).toBe(false);
  });

  it('runs onWritten after the row is written and before the wake; a throw there skips the wake', async () => {
    const order: string[] = [];
    const wake = vi.fn(async () => {
      order.push('wake');
      return true;
    });
    const host = createHostCapabilities({ wake });
    const { sessionId } = host.sessions.resolve(GROUP, { kind: 'backend' });
    await host.agent.notify(
      GROUP,
      sessionId,
      { id: 'in-w', kind: 'system', content: '{}' },
      {
        onWritten: () => {
          const db = openInboundDb(GROUP, sessionId);
          try {
            order.push(db.prepare("SELECT 1 FROM messages_in WHERE id = 'in-w'").get() ? 'written' : 'absent');
          } finally {
            db.close();
          }
        },
      },
    );
    expect(order).toEqual(['written', 'wake']);
    await expect(
      host.agent.notify(
        GROUP,
        sessionId,
        { id: 'in-x', kind: 'system', content: '{}' },
        {
          onWritten: () => {
            throw new Error('bookkeeping failed');
          },
        },
      ),
    ).rejects.toThrow('bookkeeping failed');
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it('writes a non-trigger row as context only and never wakes for it', async () => {
    const wake = vi.fn(async () => true);
    const host = createHostCapabilities({ wake });
    const { sessionId } = host.sessions.resolve(GROUP, { kind: 'backend' });
    await host.agent.notify(GROUP, sessionId, { id: 'in-ctx', kind: 'system', content: '{}' }, { trigger: false });
    await host.agent.notify(GROUP, sessionId, { id: 'in-due', kind: 'chat', content: '{}' }, { wake: false });
    const db = openInboundDb(GROUP, sessionId);
    try {
      expect(
        db.prepare("SELECT id, trigger FROM messages_in WHERE id IN ('in-ctx', 'in-due') ORDER BY id").all(),
      ).toEqual([
        { id: 'in-ctx', trigger: 0 },
        { id: 'in-due', trigger: 1 },
      ]);
    } finally {
      db.close();
    }
    expect(wake).not.toHaveBeenCalled();
  });

  it('writes a delayed message due later and leaves the wake to the sweep', async () => {
    const wake = vi.fn(async () => true);
    const host = createHostCapabilities({ wake });
    const { sessionId } = host.sessions.resolve(GROUP, { kind: 'backend' });
    const due = '2099-01-01T00:00:00.000Z';
    await host.agent.notify(GROUP, sessionId, { id: 'in-later', kind: 'chat', content: '{}' }, { processAfter: due });
    const db = openInboundDb(GROUP, sessionId);
    try {
      expect(db.prepare("SELECT process_after FROM messages_in WHERE id = 'in-later'").get()).toEqual({
        process_after: due,
      });
    } finally {
      db.close();
    }
    expect(wake).not.toHaveBeenCalled();
  });
});

describe('host capabilities: inbound queries', () => {
  it('finds the newest named sender within the recent window, past rows that name none', async () => {
    const host = createHostCapabilities({ wake: async () => true });
    const { sessionId } = host.sessions.resolve(GROUP, { kind: 'backend' });
    expect(host.sessions.query.latestSenderUserId(GROUP, 'no-such-session')).toBe('');
    await host.agent.notify(GROUP, sessionId, {
      id: 'in-v1',
      kind: 'chat',
      content: JSON.stringify({ schema: 'nanoclaw.inbound.v1', sender: { user_id: 'telegram:42' }, text: 'hi' }),
    });
    await host.agent.notify(GROUP, sessionId, {
      id: 'in-flat-empty',
      kind: 'chat',
      content: JSON.stringify({ userId: '', text: 'from a page' }),
    });
    await host.agent.notify(GROUP, sessionId, { id: 'in-bad', kind: 'chat', content: 'not json' });
    expect(host.sessions.query.latestSenderUserId(GROUP, sessionId)).toBe('telegram:42');
  });

  it('reads the reply route from the current messaging group and thread of the session', () => {
    const host = createHostCapabilities();
    expect(host.sessions.query.replyRoute(GROUP, 'missing')).toBeNull();
    createMessagingGroup({
      id: 'mg-route',
      channel_type: 'telegram',
      platform_id: 'tg:route',
      name: 'chat',
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: '2026-09-26T00:00:00Z',
    });
    const { sessionId } = host.sessions.resolve(GROUP, { kind: 'backend' });
    expect(host.sessions.query.replyRoute(GROUP, sessionId)).toEqual({ status: 'active', route: null });
    getDb()
      .prepare(`UPDATE sessions SET messaging_group_id = 'mg-route', thread_id = 'topic-7' WHERE id = ?`)
      .run(sessionId);
    expect(host.sessions.query.replyRoute(GROUP, sessionId)).toEqual({
      status: 'active',
      route: { platformId: 'tg:route', channelType: 'telegram', threadId: 'topic-7' },
    });
    getDb().prepare(`UPDATE messaging_groups SET platform_id = 'tg:moved' WHERE id = 'mg-route'`).run();
    expect(host.sessions.query.replyRoute(GROUP, sessionId)?.route?.platformId).toBe('tg:moved');
    expect(host.sessions.query.replyRoute('other_group', sessionId)).toBeNull();
  });

  it('reports inbound processing state per id, missing ids included', async () => {
    const host = createHostCapabilities({ wake: async () => true });
    const { sessionId } = host.sessions.resolve(GROUP, { kind: 'backend' });
    await host.agent.notify(GROUP, sessionId, { id: 'a', kind: 'chat', content: '{}' });
    await host.agent.notify(GROUP, sessionId, { id: 'b', kind: 'chat', content: '{}' });
    const db = openInboundDb(GROUP, sessionId);
    try {
      db.prepare("UPDATE messages_in SET status = 'completed' WHERE id = 'b'").run();
    } finally {
      db.close();
    }
    expect(host.sessions.query.inboundStatus(GROUP, sessionId, ['b', 'a', 'z'])).toEqual([
      { messageId: 'b', status: 'completed' },
      { messageId: 'a', status: 'pending' },
      { messageId: 'z', status: 'missing' },
    ]);
    expect(host.sessions.query.inboundStatus(GROUP, 'no-such-session', ['a'])).toEqual([
      { messageId: 'a', status: 'missing' },
    ]);
  });

  it('lists recent chat contents newest first and replaces the destination map only for an existing session', async () => {
    const host = createHostCapabilities({ wake: async () => true });
    const { sessionId } = host.sessions.resolve(GROUP, { kind: 'backend' });
    await host.agent.notify(GROUP, sessionId, { id: 'c1', kind: 'chat', content: '"one"' });
    await host.agent.notify(GROUP, sessionId, { id: 's1', kind: 'system', content: '"sys"' });
    await host.agent.notify(GROUP, sessionId, { id: 'c2', kind: 'chat-sdk', content: '"two"' });
    expect(host.sessions.query.recentChatContents(GROUP, sessionId, 20)).toEqual(['"two"', '"one"']);
    expect(host.sessions.query.recentChatContents(GROUP, sessionId, 1)).toEqual(['"two"']);
    expect(host.sessions.query.recentChatContents(GROUP, 'no-such-session', 20)).toEqual([]);

    const destination = {
      name: 'peer',
      display_name: 'Peer',
      type: 'agent' as const,
      channel_type: null,
      platform_id: null,
      agent_group_id: 'peer_group',
    };
    expect(host.sessions.replaceDestinations(GROUP, sessionId, [destination])).toBe(true);
    const db = openInboundDb(GROUP, sessionId);
    try {
      expect(db.prepare('SELECT name, agent_group_id FROM destinations').all()).toEqual([
        { name: 'peer', agent_group_id: 'peer_group' },
      ]);
    } finally {
      db.close();
    }
    expect(host.sessions.replaceDestinations(GROUP, 'no-such-session', [destination])).toBe(false);
    expect(fs.existsSync(inboundDbPath(GROUP, 'no-such-session'))).toBe(false);
  });

  it('reads chat turns and processing tasks read-only, creating nothing for a missing session', async () => {
    const host = createHostCapabilities({ wake: async () => true });
    const { sessionId } = host.sessions.resolve(GROUP, { kind: 'backend' });
    await host.agent.notify(GROUP, sessionId, { id: 'u1', kind: 'chat', content: JSON.stringify({ text: 'hi' }) });
    host.agent.runTask(GROUP, {
      session: { kind: 'session', sessionId },
      id: 'relation-audit-1',
      prompt: 'audit',
      processAfter: new Date().toISOString(),
      dedupe: 'task-id',
    });
    const outbound = new Database(outboundDbPath(GROUP, sessionId));
    try {
      outbound
        .prepare(`INSERT INTO messages_out (id, kind, timestamp, content) VALUES ('o1', 'chat', ?, ?)`)
        .run('2999-01-01T00:00:00.000Z', JSON.stringify({ text: 'hello' }));
      outbound
        .prepare(`INSERT INTO processing_ack (message_id, status, status_changed) VALUES (?, 'processing', ?)`)
        .run('relation-audit-1', new Date().toISOString());
    } finally {
      outbound.close();
    }
    expect(host.sessions.query.chatTurns(GROUP, sessionId).map((turn) => [turn.role, turn.text])).toEqual([
      ['user', 'hi'],
      ['assistant', 'hello'],
    ]);
    expect(host.sessions.query.processingTasks(GROUP, sessionId).map((task) => task.id)).toEqual(['relation-audit-1']);

    expect(host.sessions.query.chatTurns(GROUP, 'no-such-session')).toEqual([]);
    expect(host.sessions.query.processingTasks(GROUP, 'no-such-session')).toEqual([]);
    expect(fs.existsSync(inboundDbPath(GROUP, 'no-such-session'))).toBe(false);
    expect(fs.existsSync(outboundDbPath(GROUP, 'no-such-session'))).toBe(false);
  });
});

describe('host capabilities: board and render', () => {
  it('publishes view refresh signals and delegates rendering to the Host renderer', async () => {
    const boardSignal = vi.fn();
    const rasterize = vi.fn(async () => Buffer.from('png'));
    const host = createHostCapabilities({ boardSignal, renderer: { rasterize } });
    host.board.markDirty('widgets');
    expect(boardSignal).toHaveBeenCalledWith('widgets-dirty');
    await expect(host.render.rasterize({ html: '<p/>' }, { viewportWidth: 700 })).resolves.toEqual(Buffer.from('png'));
    expect(rasterize).toHaveBeenCalledWith({ html: '<p/>' }, { viewportWidth: 700 });
    const bare = createHostCapabilities();
    expect(() => bare.board.markDirty('widgets')).toThrow(/board signal is not configured/);
    await expect(bare.render.rasterize('http://x')).rejects.toThrow(/renderer is not configured/);
  });
});

describe('extractUserIdFromContent', () => {
  it('reads both envelope shapes and prefers the v1 sender', () => {
    expect(
      extractUserIdFromContent(
        JSON.stringify({ schema: 'nanoclaw.inbound.v1', sender: { user_id: 'telegram:1000000001' }, text: 'hi' }),
      ),
    ).toBe('telegram:1000000001');
    expect(extractUserIdFromContent(JSON.stringify({ userId: 'telegram:42', text: '继续' }))).toBe('telegram:42');
    expect(
      extractUserIdFromContent(JSON.stringify({ sender: { user_id: 'telegram:real' }, userId: 'telegram:stale' })),
    ).toBe('telegram:real');
  });

  it('returns empty for an empty id, missing fields and malformed JSON', () => {
    expect(extractUserIdFromContent(JSON.stringify({ userId: '', text: 'x' }))).toBe('');
    expect(extractUserIdFromContent(JSON.stringify({ sender: { display_name: 'no id' } }))).toBe('');
    expect(extractUserIdFromContent('not json at all')).toBe('');
  });
});

describe('host capabilities: bounded isolated tasks', () => {
  it('persists failure before stopping the container and rejects another group or a conversational session', () => {
    const stop = vi.fn((sessionId: string) => {
      expect(readTasks(sessionId)[0].status).toBe('failed');
    });
    const host = createHostCapabilities({ stop });
    const run = host.agent.runTask(GROUP, {
      session: { kind: 'isolated-run', runKey: 'inspection:synthetic' },
      id: 'bounded',
      prompt: 'synthetic',
      processAfter: new Date().toISOString(),
      dedupe: 'task-id',
    });
    const db = openInboundDb(GROUP, run.sessionId);
    db.prepare("UPDATE messages_in SET status='processing' WHERE id='bounded'").run();
    db.close();
    expect(() => host.agent.stopTask('other-group', run.sessionId, 'bounded')).toThrow('ownership');
    expect(stop).not.toHaveBeenCalled();
    host.agent.stopTask(GROUP, run.sessionId, 'bounded');
    expect(stop).toHaveBeenCalledTimes(1);
    getDb().prepare('UPDATE sessions SET thread_id=NULL WHERE id=?').run(run.sessionId);
    expect(() => host.agent.stopTask(GROUP, run.sessionId, 'bounded')).toThrow('ownership');
  });
});

describe('messages.editReplyMarkup', () => {
  const route = { channelType: 'telegram', platformId: 'telegram:-100', threadId: 'telegram:-100:11' };
  const markup = { buttons: [[{ text: '✓ Next', data: 'lhn:t' }]] };

  it('hands the edit to the channel the Host wired in', async () => {
    const editReplyMarkup = vi.fn(async () => 'edited' as const);
    const capabilities = createHostCapabilities({ editReplyMarkup });

    await expect(capabilities.messages.editReplyMarkup(route, 'telegram:-100:555', markup)).resolves.toBe('edited');

    expect(editReplyMarkup).toHaveBeenCalledWith(route, 'telegram:-100:555', markup);
  });

  it('does nothing when no channel edit is wired', async () => {
    await expect(createHostCapabilities().messages.editReplyMarkup(route, 'x', markup)).resolves.toBe('unsupported');
  });
});
