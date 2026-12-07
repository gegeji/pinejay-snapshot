import type { Migration } from './index.js';

export const migration076CreateLearningDeliveryLedger: Migration = {
  version: 76,
  name: 'learning-delivery-ledger',
  up(db) {
    db.exec(`
      CREATE TABLE learning_delivery_ledger (
        operation_id                 TEXT PRIMARY KEY,
        visible_message_out_id       TEXT NOT NULL UNIQUE,
        state_command_message_out_id TEXT,
        course_key                   TEXT NOT NULL,
        learner_key                  TEXT NOT NULL,
        actor_user_id                TEXT,
        session_id                   TEXT NOT NULL,
        in_reply_to                  TEXT,
        state_event                  TEXT NOT NULL CHECK (state_event IN (
          'teaching_delivered', 'enter_detour', 'return_to_main', 'advance_main_path'
        )),
        delivery_json                TEXT NOT NULL DEFAULT '{}',
        visible_status               TEXT NOT NULL CHECK (visible_status IN ('prepared', 'delivered')),
        state_status                 TEXT NOT NULL CHECK (state_status IN ('pending', 'committed', 'rejected')),
        platform_message_id          TEXT,
        state_error                  TEXT,
        provenance                   TEXT NOT NULL CHECK (provenance IN ('runtime', 'legacy_reconciliation')),
        prepared_at                  TEXT NOT NULL,
        delivered_at                 TEXT,
        state_finalized_at           TEXT,
        created_at                   TEXT NOT NULL
      );

      CREATE INDEX idx_learning_delivery_ledger_course
        ON learning_delivery_ledger(course_key, learner_key, created_at);
      CREATE INDEX idx_learning_delivery_ledger_session_source
        ON learning_delivery_ledger(session_id, in_reply_to);

      CREATE TABLE learning_history_annotations (
        visible_message_out_id TEXT PRIMARY KEY,
        course_key             TEXT NOT NULL,
        session_id             TEXT NOT NULL,
        in_reply_to            TEXT,
        classification         TEXT NOT NULL CHECK (classification IN ('lesson', 'non_lesson')),
        reason                 TEXT NOT NULL,
        provenance             TEXT NOT NULL CHECK (provenance = 'manual_reconciliation'),
        created_at             TEXT NOT NULL
      );

      CREATE INDEX idx_learning_history_annotations_course
        ON learning_history_annotations(course_key, session_id, classification);
    `);
  },
};
