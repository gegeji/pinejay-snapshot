import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration073CreateLearningCourses: Migration = {
  version: 73,
  name: 'learning-course-lifecycle',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE learning_courses (
        course_key                  TEXT NOT NULL REFERENCES logical_channels(id) ON DELETE CASCADE,
        learner_key                 TEXT NOT NULL,
        status                      TEXT NOT NULL DEFAULT 'planning'
                                    CHECK (status IN ('planning', 'awaiting_start_confirmation', 'active')),
        version                     INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
        purpose                     TEXT NOT NULL DEFAULT '',
        outcomes_json               TEXT NOT NULL DEFAULT '[]',
        main_path_json              TEXT NOT NULL DEFAULT '[]',
        learning_preferences_json   TEXT NOT NULL DEFAULT '[]',
        latest_revision_summary     TEXT NOT NULL DEFAULT '',
        created_at                  TEXT NOT NULL,
        updated_at                  TEXT NOT NULL,
        PRIMARY KEY (course_key, learner_key)
      );

      CREATE TABLE learning_course_revisions (
        id              TEXT PRIMARY KEY,
        operation_id    TEXT NOT NULL UNIQUE,
        course_key      TEXT NOT NULL,
        learner_key     TEXT NOT NULL,
        course_version  INTEGER NOT NULL CHECK (course_version >= 0),
        action          TEXT NOT NULL CHECK (action IN (
                          'created', 'save_draft', 'request_start', 'start', 'revise'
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

      CREATE INDEX idx_learning_course_revisions_course
        ON learning_course_revisions(course_key, learner_key, course_version DESC, created_at DESC);
    `);
  },
};
