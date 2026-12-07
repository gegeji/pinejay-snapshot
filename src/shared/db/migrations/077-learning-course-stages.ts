import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration077AddLearningCourseStages: Migration = {
  version: 77,
  name: 'learning-course-stages',
  up(db: Database.Database) {
    db.exec(`
      ALTER TABLE learning_course_revisions RENAME TO learning_course_revisions_pre_stages;
      DROP INDEX idx_learning_course_revisions_course;

      CREATE TABLE learning_course_revisions (
        id              TEXT PRIMARY KEY,
        operation_id    TEXT NOT NULL UNIQUE,
        course_key      TEXT NOT NULL,
        learner_key     TEXT NOT NULL,
        course_version  INTEGER NOT NULL CHECK (course_version >= 0),
        action          TEXT NOT NULL CHECK (action IN (
                          'created', 'save_draft', 'request_start', 'start', 'revise',
                          'transition_stage'
                        )),
        actor_user_id   TEXT,
        from_status     TEXT CHECK (
                          from_status IS NULL OR from_status IN (
                            'planning', 'awaiting_start_confirmation', 'active'
                          )
                        ),
        to_status       TEXT NOT NULL CHECK (
                          to_status IN ('planning', 'awaiting_start_confirmation', 'active')
                        ),
        reason          TEXT,
        snapshot_json   TEXT NOT NULL,
        created_at      TEXT NOT NULL,
        FOREIGN KEY (course_key, learner_key)
          REFERENCES learning_courses(course_key, learner_key) ON DELETE CASCADE
      );

      INSERT INTO learning_course_revisions
        (id, operation_id, course_key, learner_key, course_version, action,
         actor_user_id, from_status, to_status, reason, snapshot_json, created_at)
      SELECT id, operation_id, course_key, learner_key, course_version, action,
             actor_user_id, from_status, to_status, reason, snapshot_json, created_at
        FROM learning_course_revisions_pre_stages;

      DROP TABLE learning_course_revisions_pre_stages;

      CREATE INDEX idx_learning_course_revisions_course
        ON learning_course_revisions(course_key, learner_key, course_version DESC, created_at DESC);

      CREATE TABLE learning_course_stages (
        id                        TEXT PRIMARY KEY,
        course_key                TEXT NOT NULL,
        learner_key               TEXT NOT NULL,
        stage_key                 TEXT NOT NULL,
        ordinal                   INTEGER NOT NULL CHECK (ordinal >= 0),
        title                     TEXT NOT NULL,
        status                    TEXT NOT NULL CHECK (status IN ('active', 'completed', 'redirected')),
        entry_kind                TEXT NOT NULL CHECK (entry_kind IN (
                                    'initial', 'progression', 'redirection', 'legacy_import'
                                  )),
        exit_kind                 TEXT CHECK (exit_kind IS NULL OR exit_kind IN ('completed', 'redirected')),
        predecessor_stage_id      TEXT REFERENCES learning_course_stages(id),
        course_version            INTEGER NOT NULL CHECK (course_version >= 0),
        purpose                   TEXT NOT NULL,
        outcomes_json             TEXT NOT NULL,
        main_path_json            TEXT NOT NULL,
        learning_preferences_json TEXT NOT NULL,
        transition_reason         TEXT,
        started_at                TEXT NOT NULL,
        ended_at                  TEXT,
        created_at                TEXT NOT NULL,
        updated_at                TEXT NOT NULL,
        UNIQUE (course_key, learner_key, stage_key),
        UNIQUE (course_key, learner_key, ordinal),
        FOREIGN KEY (course_key, learner_key)
          REFERENCES learning_courses(course_key, learner_key) ON DELETE CASCADE
      );

      CREATE UNIQUE INDEX idx_learning_course_stages_one_active
        ON learning_course_stages(course_key, learner_key)
        WHERE status = 'active';
      CREATE INDEX idx_learning_course_stages_history
        ON learning_course_stages(course_key, learner_key, ordinal DESC);

      INSERT INTO learning_course_stages
        (id, course_key, learner_key, stage_key, ordinal, title, status,
         entry_kind, exit_kind, predecessor_stage_id, course_version, purpose,
         outcomes_json, main_path_json, learning_preferences_json,
         transition_reason, started_at, ended_at, created_at, updated_at)
      SELECT 'lcs-backfill:' || course_key || ':' || learner_key,
             course_key, learner_key, 'stage-1', 1, 'Stage 1', 'active',
             'legacy_import', NULL, NULL, version, purpose,
             outcomes_json, main_path_json, learning_preferences_json,
             'Backfilled from the active runtime course projection.',
             created_at, NULL, created_at, updated_at
        FROM learning_courses
       WHERE status = 'active'
         AND trim(purpose) <> ''
         AND json_array_length(outcomes_json) > 0
         AND json_array_length(main_path_json) > 0;
    `);
  },
};
