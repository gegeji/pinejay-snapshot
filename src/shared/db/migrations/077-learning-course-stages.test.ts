import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration001CreateInitialSchema } from './001-initial.js';
import { migration014CreateLogicalChannels } from './014-logical-channels.js';
import { migration073CreateLearningCourses } from './073-learning-course-lifecycle.js';
import { migration077AddLearningCourseStages } from './077-learning-course-stages.js';

describe('migration077AddLearningCourseStages learning course stages', () => {
  it('preserves revision history, extends its action contract, and backfills an active stage', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    migration001CreateInitialSchema.up(db);
    migration014CreateLogicalChannels.up(db);
    migration073CreateLearningCourses.up(db);
    db.prepare("INSERT INTO agent_groups (id, name, folder, created_at) VALUES ('agent', 'Agent', 'agent', 't')").run();
    db.prepare(
      "INSERT INTO logical_channels (id, name, kind, agent_group_id, created_at) VALUES ('course', 'Course', 'front', 'agent', 't')",
    ).run();
    db.prepare(
      `INSERT INTO learning_courses
         (course_key, learner_key, status, version, purpose, outcomes_json,
          main_path_json, learning_preferences_json, latest_revision_summary,
          created_at, updated_at)
       VALUES ('course', 'owner', 'active', 3, 'Purpose', '[{"id":"goal"}]',
               '[{"id":"path","label":"Path"}]', '["Preference"]', '', 't', 't')`,
    ).run();
    db.prepare(
      `INSERT INTO learning_course_revisions
         (id, operation_id, course_key, learner_key, course_version, action,
          from_status, to_status, snapshot_json, created_at)
       VALUES ('revision', 'operation', 'course', 'owner', 3, 'start',
               'awaiting_start_confirmation', 'active', '{}', 't')`,
    ).run();

    migration077AddLearningCourseStages.up(db);

    expect(db.prepare('SELECT action, course_version FROM learning_course_revisions').get()).toEqual({
      action: 'start',
      course_version: 3,
    });
    expect(
      db
        .prepare(
          `SELECT stage_key, ordinal, title, status, entry_kind, exit_kind,
                  course_version, purpose FROM learning_course_stages`,
        )
        .get(),
    ).toEqual({
      stage_key: 'stage-1',
      ordinal: 1,
      title: 'Stage 1',
      status: 'active',
      entry_kind: 'legacy_import',
      exit_kind: null,
      course_version: 3,
      purpose: 'Purpose',
    });
    expect(() =>
      db
        .prepare(
          `INSERT INTO learning_course_revisions
           (id, operation_id, course_key, learner_key, course_version, action,
            from_status, to_status, snapshot_json, created_at)
         VALUES ('stage-revision', 'stage-operation', 'course', 'owner', 4,
                 'transition_stage', 'active', 'active', '{}', 't')`,
        )
        .run(),
    ).not.toThrow();
    db.close();
  });
});
