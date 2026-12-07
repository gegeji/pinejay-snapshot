import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeSessionDb, getOutboundDb, initTestSessionDb } from './connection.js';
import { CURRENT_TURN_KEY, getCurrentTurn, setCurrentTurn, setNoCurrentTurn } from './current-turn.js';

const previousIncarnation = process.env.NANOCLAW_CONTAINER_INCARNATION_ID;

beforeEach(() => {
  process.env.NANOCLAW_CONTAINER_INCARNATION_ID = 'inc-current';
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
  if (previousIncarnation === undefined) delete process.env.NANOCLAW_CONTAINER_INCARNATION_ID;
  else process.env.NANOCLAW_CONTAINER_INCARNATION_ID = previousIncarnation;
});

describe('session_state current_turn', () => {
  it('round-trips task identity without serializing the parent tracker', () => {
    setCurrentTurn({
      classification: 'task',
      sessionId: 'session-1',
      turnId: 'turn-1',
      taskId: 'task-1',
      seriesId: 'series-1',
      inReplyTo: 'task-1',
      startedAt: '2026-07-16T00:00:00.000Z',
    });

    expect(getCurrentTurn()).toMatchObject({
      schemaVersion: 1,
      classification: 'task',
      sessionId: 'session-1',
      incarnationId: 'inc-current',
      turnId: 'turn-1',
      taskId: 'task-1',
      seriesId: 'series-1',
      inReplyTo: 'task-1',
    });
  });

  it('writes no-turn instead of deleting the row between provider calls', () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'session-1', inReplyTo: 'message-1' });
    setNoCurrentTurn('session-1');

    expect(getCurrentTurn()).toMatchObject({ classification: 'no-turn', sessionId: 'session-1' });
    const row = getOutboundDb().prepare('SELECT value FROM session_state WHERE key = ?').get(CURRENT_TURN_KEY);
    expect(row).toBeTruthy();
  });

  it('rejects a stale row from another container incarnation without using a TTL', () => {
    setCurrentTurn({ classification: 'task', sessionId: 'session-1', taskId: 'task-old' });
    process.env.NANOCLAW_CONTAINER_INCARNATION_ID = 'inc-replacement';

    expect(getCurrentTurn()).toBeUndefined();
  });

  it('reads the database on every call instead of caching the first turn', () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'session-1', inReplyTo: 'message-1' });
    expect(getCurrentTurn()?.inReplyTo).toBe('message-1');

    setCurrentTurn({ classification: 'chat', sessionId: 'session-1', inReplyTo: 'message-2' });
    expect(getCurrentTurn()?.inReplyTo).toBe('message-2');
  });

  it('rejects malformed, unknown-version, and task-without-id rows', () => {
    const writeRaw = (value: unknown) => {
      getOutboundDb()
        .prepare('INSERT OR REPLACE INTO session_state (key, value, updated_at) VALUES (?, ?, ?)')
        .run(CURRENT_TURN_KEY, typeof value === 'string' ? value : JSON.stringify(value), new Date().toISOString());
    };

    writeRaw('{bad json');
    expect(getCurrentTurn()).toBeUndefined();

    writeRaw({
      schemaVersion: 2,
      classification: 'chat',
      sessionId: 'session-1',
      incarnationId: 'inc-current',
      startedAt: 'x',
      updatedAt: 'x',
    });
    expect(getCurrentTurn()).toBeUndefined();

    writeRaw({
      schemaVersion: 1,
      classification: 'task',
      sessionId: 'session-1',
      incarnationId: 'inc-current',
      startedAt: 'x',
      updatedAt: 'x',
      taskIds: [],
      contributorIds: [],
    });
    expect(getCurrentTurn()).toBeUndefined();
  });
});
