import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration071AddLearningEpisodeState: Migration = {
  version: 71,
  name: 'goal-directed-learning-state',
  up(db: Database.Database) {
    db.exec(`
      ALTER TABLE learning_frontiers ADD COLUMN episode_phase TEXT NOT NULL DEFAULT 'ready'
        CHECK (episode_phase IN ('ready', 'awaiting_response', 'feedback_due'));
      ALTER TABLE learning_frontiers ADD COLUMN episode_version INTEGER NOT NULL DEFAULT 0
        CHECK (episode_version >= 0);
      ALTER TABLE learning_frontiers ADD COLUMN active_activity_id TEXT;
      ALTER TABLE learning_frontiers ADD COLUMN main_path_position TEXT NOT NULL DEFAULT '';
      ALTER TABLE learning_frontiers ADD COLUMN focus_outcomes_json TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE learning_frontiers ADD COLUMN detour_stack_json TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE learning_frontiers ADD COLUMN last_delivery_json TEXT NOT NULL DEFAULT 'null';
      ALTER TABLE learning_frontiers ADD COLUMN consecutive_activity_count INTEGER NOT NULL DEFAULT 0
        CHECK (consecutive_activity_count >= 0);

      ALTER TABLE learning_activities ADD COLUMN goal_ids_json TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE learning_activities ADD COLUMN activity_reason TEXT NOT NULL DEFAULT 'diagnostic'
        CHECK (activity_reason IN (
          'learner_request', 'diagnostic', 'spaced_review', 'transfer', 'narrow_remediation'
        ));
      ALTER TABLE learning_activities ADD COLUMN continuation_policy TEXT NOT NULL DEFAULT 'stop_after_feedback'
        CHECK (continuation_policy IN ('stop_after_feedback', 'learner_requested_drill'));

      UPDATE learning_actions
         SET status = 'stale'
       WHERE status = 'pending'
         AND activity_id IN (
           SELECT older.id
             FROM learning_activities older
            WHERE older.status = 'pending'
              AND EXISTS (
                SELECT 1
                  FROM learning_activities newer
                 WHERE newer.course_key = older.course_key
                   AND newer.learner_key = older.learner_key
                   AND newer.status = 'pending'
                   AND (newer.created_at > older.created_at OR
                        (newer.created_at = older.created_at AND newer.id > older.id))
              )
         );
      UPDATE learning_activities
         SET status = 'stale'
       WHERE status = 'pending'
         AND EXISTS (
           SELECT 1
             FROM learning_activities newer
            WHERE newer.course_key = learning_activities.course_key
              AND newer.learner_key = learning_activities.learner_key
              AND newer.status = 'pending'
              AND (newer.created_at > learning_activities.created_at OR
                   (newer.created_at = learning_activities.created_at AND newer.id > learning_activities.id))
         );

      CREATE UNIQUE INDEX idx_learning_one_pending_activity
        ON learning_activities(course_key, learner_key)
        WHERE status = 'pending';

      UPDATE learning_frontiers
         SET episode_phase = 'awaiting_response',
             active_activity_id = (
               SELECT id
                 FROM learning_activities
                WHERE course_key = learning_frontiers.course_key
                  AND learner_key = learning_frontiers.learner_key
                  AND status = 'pending'
                ORDER BY created_at DESC, id DESC
                LIMIT 1
             )
       WHERE EXISTS (
         SELECT 1
           FROM learning_activities
          WHERE course_key = learning_frontiers.course_key
            AND learner_key = learning_frontiers.learner_key
            AND status = 'pending'
       );

      CREATE TABLE learning_state_transitions (
        id               TEXT PRIMARY KEY,
        course_key       TEXT NOT NULL,
        learner_key      TEXT NOT NULL,
        episode_version  INTEGER NOT NULL CHECK (episode_version >= 0),
        from_phase       TEXT NOT NULL CHECK (from_phase IN ('ready', 'awaiting_response', 'feedback_due')),
        to_phase         TEXT NOT NULL CHECK (to_phase IN ('ready', 'awaiting_response', 'feedback_due')),
        event            TEXT NOT NULL CHECK (event IN (
          'activity_sent', 'button_response', 'text_response', 'feedback_delivered',
          'teaching_delivered', 'enter_detour', 'return_to_main', 'advance_main_path',
          'stale_activity_released'
        )),
        activity_id      TEXT,
        metadata_json    TEXT NOT NULL DEFAULT '{}',
        created_at       TEXT NOT NULL
      );
      CREATE INDEX idx_learning_state_transitions_course
        ON learning_state_transitions(course_key, learner_key, created_at DESC);
    `);
  },
};
