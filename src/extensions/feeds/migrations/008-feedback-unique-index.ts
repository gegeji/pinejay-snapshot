import type { FeedMigration } from './index.js';

export const migration008AddUniqueActiveFeedbackIndex: FeedMigration = {
  version: 8,
  name: 'feedback-unique-index',
  up(db) {
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_feedback_unique_active
        ON feedback(user_id, item_ids, source)
        WHERE undone_at IS NULL;
    `);
  },
};
