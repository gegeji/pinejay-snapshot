import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration070CreateLearningRuntimeTables } from './070-dynamic-learning-runtime.js';
import { migration071AddLearningEpisodeState } from './071-goal-directed-learning-state.js';
import { migration072AddLearningHandoffs } from './072-learning-handoff-controls.js';

describe('migration072AddLearningHandoffs learning handoff controls', () => {
  it('adds bounded continuation state and enforces one pending handoff', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE agent_groups (id TEXT PRIMARY KEY);
      CREATE TABLE sessions (id TEXT PRIMARY KEY);
      INSERT INTO agent_groups (id) VALUES ('agent');
      INSERT INTO sessions (id) VALUES ('session');
    `);
    migration070CreateLearningRuntimeTables.up(db);
    migration071AddLearningEpisodeState.up(db);
    migration072AddLearningHandoffs.up(db);
    db.prepare(
      `INSERT INTO learning_frontiers
         (course_key, learner_key, adapter_id, adapter_version, created_at, updated_at)
       VALUES ('course', 'learner', 'adapter', '1', '2026-01-01', '2026-01-01')`,
    ).run();

    expect(db.prepare('SELECT continuation_mode, auto_remaining FROM learning_frontiers').get()).toEqual({
      continuation_mode: 'manual',
      auto_remaining: 0,
    });

    const insert = db.prepare(
      `INSERT INTO learning_handoffs
         (id, course_key, learner_key, agent_group_id, session_id,
          message_out_id, frontier_version, episode_version,
          continuation_mode, auto_remaining, created_at)
       VALUES (?, 'course', 'learner', 'agent', 'session', ?, 0, 0, 'manual', 0, '2026-01-01')`,
    );
    insert.run('lh-1', 'out-1');
    expect(() => insert.run('lh-2', 'out-2')).toThrow();
    expect(() =>
      db.prepare("UPDATE learning_frontiers SET continuation_mode = 'bounded_auto', auto_remaining = 4").run(),
    ).toThrow();
    db.close();
  });
});
