import type { FeedMigration } from './index.js';

export const migration023AddEmailReceivedIndex: FeedMigration = {
  version: 23,
  name: 'email-received-index',
  up(db) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_email_items_received ON email_items(datetime(received_at), id);
    `);
  },
};
