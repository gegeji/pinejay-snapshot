import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration001CreateInitialSchema } from './001-initial.js';
import { migration014CreateLogicalChannels } from './014-logical-channels.js';
import { migration073CreateLearningCourses } from './073-learning-course-lifecycle.js';

const TS = '2026-07-28T00:00:00.000Z';

function setup(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migration001CreateInitialSchema.up(db);
  migration014CreateLogicalChannels.up(db);
  migration073CreateLearningCourses.up(db);
  db.prepare('INSERT INTO agent_groups (id, name, folder, created_at) VALUES (?, ?, ?, ?)').run(
    'agent',
    'Agent',
    'agent',
    TS,
  );
  db.prepare('INSERT INTO logical_channels (id, name, kind, agent_group_id, created_at) VALUES (?, ?, ?, ?, ?)').run(
    'course',
    'Course',
    'front',
    'agent',
    TS,
  );
  return db;
}

describe('migration073CreateLearningCourses learning course lifecycle', () => {
  it('creates a constrained current projection and append-only revision ledger', () => {
    const db = setup();
    db.prepare(
      `INSERT INTO learning_courses
         (course_key, learner_key, created_at, updated_at)
       VALUES ('course', 'owner', ?, ?)`,
    ).run(TS, TS);
    db.prepare(
      `INSERT INTO learning_course_revisions
         (id, operation_id, course_key, learner_key, course_version, action,
          from_status, to_status, snapshot_json, created_at)
       VALUES ('rev-1', 'op-1', 'course', 'owner', 0, 'created', NULL,
               'planning', '{}', ?)`,
    ).run(TS);

    expect(db.prepare('SELECT status, version, learning_preferences_json FROM learning_courses').get()).toEqual({
      status: 'planning',
      version: 0,
      learning_preferences_json: '[]',
    });
    expect(() =>
      db
        .prepare(
          `INSERT INTO learning_course_revisions
             (id, operation_id, course_key, learner_key, course_version, action,
              from_status, to_status, snapshot_json, created_at)
           VALUES ('rev-2', 'op-1', 'course', 'owner', 1, 'save_draft',
                   'planning', 'planning', '{}', ?)`,
        )
        .run(TS),
    ).toThrow();
    expect(() => db.prepare("UPDATE learning_courses SET status = 'ready'").run()).toThrow();
    expect(() => db.prepare("UPDATE learning_course_revisions SET action = 'delete'").run()).toThrow();
    db.close();
  });

  it('cascades the projection and all revisions with the logical channel', () => {
    const db = setup();
    db.prepare(
      `INSERT INTO learning_courses
         (course_key, learner_key, created_at, updated_at)
       VALUES ('course', 'owner', ?, ?)`,
    ).run(TS, TS);
    db.prepare(
      `INSERT INTO learning_course_revisions
         (id, operation_id, course_key, learner_key, course_version, action,
          from_status, to_status, snapshot_json, created_at)
       VALUES ('rev-1', 'op-1', 'course', 'owner', 0, 'created', NULL,
               'planning', '{}', ?)`,
    ).run(TS);

    db.prepare("DELETE FROM logical_channels WHERE id = 'course'").run();
    expect(db.prepare('SELECT COUNT(*) AS count FROM learning_courses').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM learning_course_revisions').get()).toEqual({ count: 0 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    db.close();
  });
});
