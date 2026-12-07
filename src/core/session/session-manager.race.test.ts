import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, createAgentGroup, createMessagingGroup } from '../../shared/db/index.js';
import { getDb } from '../../shared/db/connection.js';
import { createSession, findBackendSession, getActiveSessions } from '../../shared/db/sessions.js';
import { resolveSession } from './session-manager.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

function now(): string {
  return new Date().toISOString();
}

describe('resolveSession race defense', () => {
  beforeEach(() => {
    initMigratedTestDb();
    createAgentGroup({
      id: 'ag-1',
      name: 'Agent',
      folder: 'agent',
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-1',
      channel_type: 'discord',
      platform_id: 'chan-1',
      name: 'Gen',
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });
  });

  afterEach(() => {
    closeDb();
  });

  it('migration 025 installs the partial UNIQUE index', () => {
    const idx = getDb()
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_sessions_unique_active'")
      .get();
    expect(idx).toBeDefined();
  });

  it('two parallel resolveSession calls produce exactly one session', async () => {
    const [a, b] = await Promise.all([
      Promise.resolve().then(() => resolveSession('ag-1', 'mg-1', null, 'shared')),
      Promise.resolve().then(() => resolveSession('ag-1', 'mg-1', null, 'shared')),
    ]);
    expect(a.session.id).toBe(b.session.id);
    expect([a.created, b.created].filter(Boolean).length).toBe(1);

    const active = getActiveSessions().filter((s) => s.agent_group_id === 'ag-1' && s.messaging_group_id === 'mg-1');
    expect(active).toHaveLength(1);
  });

  it('partial UNIQUE rejects a second active session for the same scope', () => {
    const { session: first } = resolveSession('ag-1', 'mg-1', null, 'shared');
    expect(() => {
      getDb()
        .prepare(
          `INSERT INTO sessions
             (id, agent_group_id, messaging_group_id, thread_id, status, container_status, last_active, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('sess-duplicate', 'ag-1', 'mg-1', null, 'active', 'stopped', null, now());
    }).toThrow(/UNIQUE constraint failed/);

    const active = getActiveSessions().filter((s) => s.agent_group_id === 'ag-1' && s.messaging_group_id === 'mg-1');
    expect(active).toHaveLength(1);
    expect(active[0].id).toBe(first.id);
  });

  it('UNIQUE allows reopening after a session is closed', () => {
    const { session: first } = resolveSession('ag-1', 'mg-1', null, 'shared');
    getDb().prepare("UPDATE sessions SET status='closed' WHERE id=?").run(first.id);

    const { session: second, created } = resolveSession('ag-1', 'mg-1', null, 'shared');
    expect(created).toBe(true);
    expect(second.id).not.toBe(first.id);

    const active = getActiveSessions();
    expect(active).toHaveLength(1);
    expect(active[0].id).toBe(second.id);
  });

  it('per-thread mode keeps thread sessions distinct', () => {
    const { session: t1 } = resolveSession('ag-1', 'mg-1', 'thread-A', 'per-thread');
    const { session: t2 } = resolveSession('ag-1', 'mg-1', 'thread-B', 'per-thread');
    expect(t1.id).not.toBe(t2.id);
    expect(getActiveSessions()).toHaveLength(2);
  });

  it('an isolated-run session is never taken for the group backend session', () => {
    const base = {
      agent_group_id: 'ag-1',
      messaging_group_id: null,
      logical_channel_id: null,
      status: 'active' as const,
      container_status: 'stopped' as const,
      last_active: null,
    };
    createSession({ ...base, id: 'backend-1', thread_id: null, created_at: '2026-01-01T00:00:00.000Z' });
    createSession({
      ...base,
      id: 'run-1',
      thread_id: 'auditor:member-review-x',
      created_at: '2026-01-02T00:00:00.000Z',
    });

    expect(findBackendSession('ag-1')?.id).toBe('backend-1');
    getDb().prepare("UPDATE sessions SET status='closed' WHERE id='backend-1'").run();
    expect(findBackendSession('ag-1')).toBeUndefined();
  });

  it('shared mode coalesces NULL thread_id under UNIQUE', () => {
    const { session: a } = resolveSession('ag-1', 'mg-1', null, 'shared');
    const { session: b } = resolveSession('ag-1', 'mg-1', null, 'shared');
    expect(a.id).toBe(b.id);
    expect(getActiveSessions()).toHaveLength(1);
  });
});
