import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration070CreateLearningRuntimeTables } from './070-dynamic-learning-runtime.js';
import { migration071AddLearningEpisodeState } from './071-goal-directed-learning-state.js';

describe('migration071AddLearningEpisodeState goal-directed learning state', () => {
  it('stales duplicate pending activities and enforces one unresolved card', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = OFF');
    db.exec(`
      CREATE TABLE agent_groups (id TEXT PRIMARY KEY);
      CREATE TABLE sessions (id TEXT PRIMARY KEY);
    `);
    migration070CreateLearningRuntimeTables.up(db);
    db.prepare(
      `INSERT INTO learning_frontiers
         (course_key, learner_key, adapter_id, adapter_version, created_at, updated_at)
       VALUES ('course', 'learner', 'adapter', '1', '2026-01-01', '2026-01-01')`,
    ).run();
    const insert = db.prepare(
      `INSERT INTO learning_activities
         (id, course_key, learner_key, agent_group_id, session_id, message_out_id,
          move, manifest_json, frontier_version, created_at)
       VALUES (?, 'course', 'learner', 'agent', 'session', ?, 'diagnose', ?, 0, ?)`,
    );
    insert.run('older', 'out-1', '{}', '2026-01-01T00:00:00Z');
    insert.run('newer', 'out-2', '{}', '2026-01-01T00:01:00Z');

    migration071AddLearningEpisodeState.up(db);

    expect(db.prepare('SELECT id, status FROM learning_activities ORDER BY id').all()).toEqual([
      expect.objectContaining({ id: 'newer', status: 'pending' }),
      expect.objectContaining({ id: 'older', status: 'stale' }),
    ]);
    expect(db.prepare('SELECT episode_phase, active_activity_id FROM learning_frontiers').get()).toEqual({
      episode_phase: 'awaiting_response',
      active_activity_id: 'newer',
    });
    expect(() => insert.run('third', 'out-3', '{}', '2026-01-01T00:02:00Z')).toThrow();
    db.close();
  });
});
