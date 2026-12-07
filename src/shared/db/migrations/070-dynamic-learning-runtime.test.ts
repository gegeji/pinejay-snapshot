import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration001CreateInitialSchema } from './001-initial.js';
import { migration014CreateLogicalChannels } from './014-logical-channels.js';
import { migration070CreateLearningRuntimeTables } from './070-dynamic-learning-runtime.js';

describe('migration070CreateLearningRuntimeTables dynamic learning runtime', () => {
  it('creates course state, activity, opaque action, and evidence tables', () => {
    const db = new Database(':memory:');
    migration001CreateInitialSchema.up(db);
    migration014CreateLogicalChannels.up(db);
    migration070CreateLearningRuntimeTables.up(db);
    db.prepare('INSERT INTO agent_groups (id, name, folder, created_at) VALUES (?, ?, ?, ?)').run(
      'main',
      'Main',
      'main',
      '2026-07-26T00:00:00.000Z',
    );
    db.prepare(
      `INSERT INTO sessions
         (id, agent_group_id, status, container_status, created_at)
       VALUES ('sess', 'main', 'active', 'stopped', '2026-07-26T00:00:00.000Z')`,
    ).run();

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'learning_%' ORDER BY name")
      .all() as Array<{ name: string }>;

    expect(tables.map((row) => row.name)).toEqual([
      'learning_actions',
      'learning_activities',
      'learning_evidence',
      'learning_frontiers',
    ]);
  });

  it('rejects duplicate semantic actions inside one activity', () => {
    const db = new Database(':memory:');
    migration001CreateInitialSchema.up(db);
    migration070CreateLearningRuntimeTables.up(db);
    db.prepare('INSERT INTO agent_groups (id, name, folder, created_at) VALUES (?, ?, ?, ?)').run(
      'main',
      'Main',
      'main',
      '2026-07-26T00:00:00.000Z',
    );
    db.prepare(
      `INSERT INTO sessions
         (id, agent_group_id, status, container_status, created_at)
       VALUES ('sess', 'main', 'active', 'stopped', '2026-07-26T00:00:00.000Z')`,
    ).run();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO learning_activities
         (id, course_key, learner_key, agent_group_id, session_id, message_out_id,
          move, manifest_json, frontier_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('la-1', 'course', 'owner', 'main', 'sess', 'out-1', 'predict', '{}', 0, now);

    const insert = db.prepare(
      `INSERT INTO learning_actions
         (token, activity_id, action_key, label, selected_label, value_json)
       VALUES (?, 'la-1', 'a', 'A', 'A', '"A"')`,
    );
    insert.run('token-1');
    expect(() => insert.run('token-2')).toThrow();
  });
});
