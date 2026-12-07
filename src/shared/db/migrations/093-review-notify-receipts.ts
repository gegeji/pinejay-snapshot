import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration093CreateReviewNotifyReceipts: Migration = {
  version: 93,
  name: 'review-notify-receipts',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS review_notify_receipts (
        message_out_id TEXT PRIMARY KEY,
        session_id      TEXT NOT NULL,
        notified_at     TEXT NOT NULL
      ) WITHOUT ROWID;
    `);
  },
};
