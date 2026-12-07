import type { FeedMigration } from './index.js';

export const migration007CreateFeedback: FeedMigration = {
  version: 7,
  name: 'feedback-table',
  up(db) {
    db.exec(`
      CREATE TABLE feedback (
        id                    INTEGER PRIMARY KEY AUTOINCREMENT,
        source                TEXT NOT NULL CHECK (source IN ('alpha','gamma','delta')),
        kind                  TEXT NOT NULL CHECK (kind IN ('negative','positive','elaborate','free_text','ambiguous')),
        item_ids              TEXT,
        raw_text              TEXT,
        derived_rule_id       TEXT,
        channel               TEXT NOT NULL,
        user_id               TEXT NOT NULL,
        original_message_id   TEXT,
        digest_briefing_id    INTEGER,
        ts                    TEXT NOT NULL,
        undone_at             TEXT,
        undone_reason         TEXT
      );
      CREATE INDEX idx_feedback_ts ON feedback(ts);
      CREATE INDEX idx_feedback_rule ON feedback(derived_rule_id);
      CREATE INDEX idx_feedback_source_kind ON feedback(source, kind);
    `);
  },
};
