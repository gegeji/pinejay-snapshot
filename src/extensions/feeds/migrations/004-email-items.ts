import type { FeedMigration } from './index.js';

export const migration004CreateEmailItems: FeedMigration = {
  version: 4,
  name: 'email-items',
  up(db) {
    db.exec(`
      CREATE TABLE email_items (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        account          TEXT NOT NULL,
        account_label    TEXT NOT NULL,
        message_id       TEXT NOT NULL,
        from_email       TEXT NOT NULL,
        from_name        TEXT,
        subject          TEXT NOT NULL,
        body             TEXT NOT NULL,
        received_at      TEXT NOT NULL,
        fetched_at       TEXT NOT NULL,
        importance       TEXT CHECK (importance IN ('high','normal','low')),
        starred          INTEGER NOT NULL DEFAULT 0,
        summarized_at    TEXT,
        urgent_pushed_at TEXT,
        UNIQUE(account, message_id)
      );
      CREATE INDEX idx_email_items_unsummarized ON email_items(summarized_at, datetime(received_at), id);
      CREATE INDEX idx_email_items_urgent ON email_items(urgent_pushed_at, received_at);
    `);
  },
};
