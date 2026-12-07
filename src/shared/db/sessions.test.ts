import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Session } from '../types.js';
import { closeDb } from './connection.js';
import { createAgentGroup } from './agent-groups.js';
import { createMessagingGroup } from './messaging-groups.js';
import { advanceSessionReviewAnalysis, createSession, getSession, reconcileStaleContainerStatus } from './sessions.js';
import { initMigratedTestDb } from './__tests__/migrated-test-db.js';

function session(over: Partial<Session> = {}): Session {
  const id = over.id ?? 'sess-1';
  return {
    id,
    agent_group_id: 'g1',
    messaging_group_id: 'mg-1',
    thread_id: `t-${id}`,
    logical_channel_id: null,
    status: 'active',
    container_status: 'stopped',
    last_active: '2026-06-21T03:00:23.000Z',
    created_at: '2026-06-01T00:00:00.000Z',
    ...over,
  };
}

beforeEach(() => {
  initMigratedTestDb();
  createAgentGroup({
    id: 'g1',
    name: 'G1',
    folder: 'g1',
    created_at: '2026-06-01T00:00:00.000Z',
  });
  createMessagingGroup({
    id: 'mg-1',
    channel_type: 'telegram',
    platform_id: 'telegram:-100',
    name: 'G1 chat',
    is_group: 1,
    unknown_sender_policy: 'strict',
    created_at: '2026-06-01T00:00:00.000Z',
  });
});

afterEach(() => {
  closeDb();
});

describe('reconcileStaleContainerStatus (boot-time)', () => {
  it('resets stale running/idle rows to stopped and leaves stopped untouched', () => {
    createSession(session({ id: 'a', container_status: 'running' }));
    createSession(session({ id: 'b', container_status: 'idle' }));
    createSession(session({ id: 'c', container_status: 'stopped' }));

    const reset = reconcileStaleContainerStatus();

    expect(reset).toBe(2);
    expect(getSession('a')?.container_status).toBe('stopped');
    expect(getSession('b')?.container_status).toBe('stopped');
    expect(getSession('c')?.container_status).toBe('stopped');
  });

  it('does not touch last_active (only the status leaks on crash)', () => {
    createSession(session({ id: 'a', container_status: 'running', last_active: '2026-06-21T03:00:23.000Z' }));
    reconcileStaleContainerStatus();
    expect(getSession('a')?.last_active).toBe('2026-06-21T03:00:23.000Z');
  });

  it('is a no-op (returns 0) when nothing is stale', () => {
    createSession(session({ id: 'a', container_status: 'stopped' }));
    expect(reconcileStaleContainerStatus()).toBe(0);
    createSession(session({ id: 'b', container_status: 'running' }));
    expect(reconcileStaleContainerStatus()).toBe(1);
    expect(reconcileStaleContainerStatus()).toBe(0);
  });

  it('targets exactly the running and idle statuses', () => {
    createSession(session({ id: 'a', container_status: 'running' }));
    createSession(session({ id: 'b', container_status: 'idle' }));
    expect(reconcileStaleContainerStatus()).toBe(2);
  });
});

describe('review analysis position', () => {
  it('advances monotonically and survives replays', () => {
    createSession(session());

    advanceSessionReviewAnalysis('sess-1', 12);
    advanceSessionReviewAnalysis('sess-1', 7);
    advanceSessionReviewAnalysis('sess-1', 12);

    expect(getSession('sess-1')).toMatchObject({ review_analyzed_seq: 12, review_last_seq: 12 });
  });
});
