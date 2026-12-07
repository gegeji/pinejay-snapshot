import type { FeedMigration } from './index.js';

export const migration005RecreateEmailUnsummarizedIndex: FeedMigration = {
  version: 5,
  name: 'email-indexes',
  up(db) {
    db.exec(`
      DROP INDEX IF EXISTS idx_email_items_unsummarized;
      CREATE INDEX idx_email_items_unsummarized ON email_items(summarized_at, datetime(received_at), id);
    `);
  },
};
