import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initDb } from './connection.js';
import { runMigrations } from './migrations/index.js';
import { getSpawnPauseState, isSpawnPaused, setSpawnPause } from './spawn-pause.js';

const NOW = '2026-07-02T00:00:00.000Z';

beforeEach(() => {
  initDb(':memory:');
  runMigrations(getDb());
});
afterEach(() => closeDb());

describe('spawn-pause', () => {
  it('defaults to not paused on a fresh install (migration 054 seed row)', () => {
    expect(isSpawnPaused()).toBe(false);
    const state = getSpawnPauseState();
    expect(state.paused).toBe(false);
    expect(state.reason).toBeNull();
  });

  it('setSpawnPause(true) flips the flag and records actor/reason', () => {
    setSpawnPause(true, { actorKind: 'host', actorId: 'operator1', reason: 'incident-123', now: NOW });
    expect(isSpawnPaused()).toBe(true);
    const state = getSpawnPauseState();
    expect(state).toEqual({
      paused: true,
      reason: 'incident-123',
      actorKind: 'host',
      actorId: 'operator1',
      updatedAt: NOW,
    });
  });

  it('setSpawnPause(false) resumes and overwrites the previous reason/actor', () => {
    setSpawnPause(true, { actorKind: 'host', actorId: 'operator1', reason: 'incident-123', now: NOW });
    setSpawnPause(false, { actorKind: 'host', actorId: 'operator2', now: '2026-07-02T01:00:00.000Z' });
    expect(isSpawnPaused()).toBe(false);
    const state = getSpawnPauseState();
    expect(state.actorId).toBe('operator2');
    expect(state.reason).toBeNull();
  });

  it('is idempotent — repeated identical calls do not create extra rows', () => {
    setSpawnPause(true, { actorKind: 'host', actorId: 'operator1', now: NOW });
    setSpawnPause(true, { actorKind: 'host', actorId: 'operator1', now: NOW });
    const row = getDb().prepare('SELECT COUNT(*) AS n FROM spawn_pause_state').get() as { n: number };
    expect(row.n).toBe(1);
  });
});
