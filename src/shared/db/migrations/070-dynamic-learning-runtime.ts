import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration070CreateLearningRuntimeTables: Migration = {
  version: 70,
  name: 'dynamic-learning-runtime',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE learning_frontiers (
        course_key                TEXT NOT NULL,
        learner_key               TEXT NOT NULL,
        adapter_id                TEXT NOT NULL,
        adapter_version           TEXT NOT NULL,
        version                   INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
        anchor_goal               TEXT NOT NULL DEFAULT '',
        active_question           TEXT NOT NULL DEFAULT '',
        active_concepts_json      TEXT NOT NULL DEFAULT '[]',
        prerequisite_gaps_json    TEXT NOT NULL DEFAULT '[]',
        open_inquiries_json       TEXT NOT NULL DEFAULT '[]',
        evidence_summary_json     TEXT NOT NULL DEFAULT '[]',
        review_due_json           TEXT NOT NULL DEFAULT '[]',
        next_move_candidates_json TEXT NOT NULL DEFAULT '[]',
        created_at                TEXT NOT NULL,
        updated_at                TEXT NOT NULL,
        PRIMARY KEY (course_key, learner_key)
      );

      CREATE TABLE learning_activities (
        id                    TEXT PRIMARY KEY,
        course_key            TEXT NOT NULL,
        learner_key           TEXT NOT NULL,
        agent_group_id        TEXT NOT NULL REFERENCES agent_groups(id),
        session_id            TEXT NOT NULL REFERENCES sessions(id),
        message_out_id        TEXT NOT NULL UNIQUE,
        platform_id           TEXT,
        channel_type          TEXT,
        thread_id             TEXT,
        move                  TEXT NOT NULL CHECK (move IN (
          'orient', 'diagnose', 'explain', 'model', 'predict', 'retrieve',
          'compare', 'practice', 'self_explain', 'transfer', 'reflect', 'review'
        )),
        target_concepts_json  TEXT NOT NULL DEFAULT '[]',
        manifest_json         TEXT NOT NULL,
        frontier_version      INTEGER NOT NULL CHECK (frontier_version >= 0),
        status                TEXT NOT NULL DEFAULT 'pending'
                              CHECK (status IN ('pending', 'completed', 'stale')),
        selected_action_key   TEXT,
        selected_response_json TEXT,
        platform_message_id   TEXT,
        created_at            TEXT NOT NULL,
        completed_at          TEXT
      );
      CREATE INDEX idx_learning_activities_course
        ON learning_activities(course_key, learner_key, created_at DESC);
      CREATE INDEX idx_learning_activities_session
        ON learning_activities(session_id, created_at DESC);

      CREATE TABLE learning_actions (
        token             TEXT PRIMARY KEY,
        activity_id       TEXT NOT NULL REFERENCES learning_activities(id) ON DELETE CASCADE,
        action_key        TEXT NOT NULL,
        label             TEXT NOT NULL,
        selected_label    TEXT NOT NULL,
        value_json        TEXT NOT NULL,
        evidence_key      TEXT,
        status            TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'completed', 'stale')),
        callback_query_id TEXT UNIQUE,
        consumed_by       TEXT,
        consumed_at       TEXT,
        UNIQUE (activity_id, action_key)
      );
      CREATE INDEX idx_learning_actions_activity ON learning_actions(activity_id);

      CREATE TABLE learning_evidence (
        id               TEXT PRIMARY KEY,
        course_key       TEXT NOT NULL,
        learner_key      TEXT NOT NULL,
        activity_id      TEXT REFERENCES learning_activities(id),
        move             TEXT NOT NULL,
        concept_id       TEXT,
        evidence_key     TEXT,
        response_json    TEXT NOT NULL,
        correctness      INTEGER CHECK (correctness IN (0, 1) OR correctness IS NULL),
        confidence       REAL CHECK (confidence BETWEEN 0.0 AND 1.0 OR confidence IS NULL),
        actor_user_id    TEXT,
        frontier_version INTEGER NOT NULL CHECK (frontier_version >= 0),
        created_at       TEXT NOT NULL
      );
      CREATE INDEX idx_learning_evidence_course
        ON learning_evidence(course_key, learner_key, created_at DESC);
      CREATE UNIQUE INDEX idx_learning_evidence_activity_once
        ON learning_evidence(activity_id)
        WHERE activity_id IS NOT NULL;
    `);
  },
};
