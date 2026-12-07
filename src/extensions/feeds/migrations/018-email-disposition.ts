import type { FeedMigration } from './index.js';

export const migration018AddEmailDisposition: FeedMigration = {
  version: 18,
  name: 'email-disposition',
  up(db) {
    db.exec(`
      ALTER TABLE email_items ADD COLUMN disposition TEXT
        CHECK (disposition IN ('summarized', 'suppressed', 'skipped'));
      ALTER TABLE email_items ADD COLUMN disposition_at TEXT;
      ALTER TABLE email_items ADD COLUMN disposition_reason TEXT;
      ALTER TABLE email_items ADD COLUMN disposition_actor TEXT;

      UPDATE email_items
         SET disposition = 'summarized',
             disposition_at = summarized_at
       WHERE summarized_at IS NOT NULL;

      DROP INDEX IF EXISTS idx_email_items_unsummarized;
      CREATE INDEX idx_email_items_pending ON email_items(disposition, datetime(received_at), id);
    `);
  },
};
