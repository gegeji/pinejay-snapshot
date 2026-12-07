import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration072AddLearningHandoffs: Migration = {
  version: 72,
  name: 'learning-handoff-controls',
  up(db: Database.Database) {
    db.exec(`
      ALTER TABLE learning_frontiers ADD COLUMN continuation_mode TEXT NOT NULL DEFAULT 'manual'
        CHECK (continuation_mode IN ('manual', 'bounded_auto'));
      ALTER TABLE learning_frontiers ADD COLUMN auto_remaining INTEGER NOT NULL DEFAULT 0
        CHECK (auto_remaining BETWEEN 0 AND 3);

      CREATE TABLE learning_handoffs (
        id                  TEXT PRIMARY KEY,
        course_key          TEXT NOT NULL,
        learner_key         TEXT NOT NULL,
        agent_group_id      TEXT NOT NULL REFERENCES agent_groups(id),
        session_id          TEXT NOT NULL REFERENCES sessions(id),
        message_out_id      TEXT NOT NULL UNIQUE,
        platform_id         TEXT,
        channel_type        TEXT,
        thread_id           TEXT,
        frontier_version    INTEGER NOT NULL CHECK (frontier_version >= 0),
        episode_version     INTEGER NOT NULL CHECK (episode_version >= 0),
        continuation_mode   TEXT NOT NULL CHECK (continuation_mode IN ('manual', 'bounded_auto')),
        auto_remaining      INTEGER NOT NULL CHECK (auto_remaining BETWEEN 0 AND 3),
        auto_triggered      INTEGER NOT NULL DEFAULT 0 CHECK (auto_triggered IN (0, 1)),
        status              TEXT NOT NULL DEFAULT 'pending'
                            CHECK (status IN ('pending', 'completed', 'stale')),
        selected_action_key TEXT,
        platform_message_id TEXT,
        created_at          TEXT NOT NULL,
        completed_at        TEXT
      );
      CREATE INDEX idx_learning_handoffs_course
        ON learning_handoffs(course_key, learner_key, created_at DESC);
      CREATE UNIQUE INDEX idx_learning_one_pending_handoff
        ON learning_handoffs(course_key, learner_key)
        WHERE status = 'pending';

      CREATE TABLE learning_handoff_actions (
        token             TEXT PRIMARY KEY,
        handoff_id        TEXT NOT NULL REFERENCES learning_handoffs(id) ON DELETE CASCADE,
        action_key        TEXT NOT NULL CHECK (action_key IN (
          'continue', 'reexplain', 'example', 'practice', 'enable_auto', 'pause_auto'
        )),
        label             TEXT NOT NULL,
        selected_label    TEXT NOT NULL,
        status            TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'completed', 'stale')),
        callback_query_id TEXT UNIQUE,
        consumed_by       TEXT,
        consumed_at       TEXT,
        UNIQUE (handoff_id, action_key)
      );
      CREATE INDEX idx_learning_handoff_actions_handoff
        ON learning_handoff_actions(handoff_id);
    `);
  },
};
