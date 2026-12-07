import type { FeedMigration } from './index.js';

export const migration020CreateEmailDigestWindows: FeedMigration = {
  version: 20,
  name: 'email-digest-windows',
  up(db) {
    db.exec(`
      CREATE TABLE email_digest_windows (
        window_key         TEXT PRIMARY KEY,
        logical_channel_id TEXT NOT NULL,
        period_start       TEXT,
        period_end         TEXT NOT NULL,
        email_ids_json     TEXT NOT NULL,
        suppressed_ids_json TEXT NOT NULL,
        batch_count        INTEGER NOT NULL,
        created_at         TEXT NOT NULL,
        deadline_at        TEXT NOT NULL,
        finalized_at       TEXT
      );
      CREATE INDEX idx_email_digest_windows_open ON email_digest_windows(finalized_at, deadline_at);

      CREATE TABLE email_digest_batches (
        operation_id  TEXT PRIMARY KEY,
        window_key    TEXT NOT NULL REFERENCES email_digest_windows(window_key),
        coverage_json TEXT NOT NULL,
        accepted_at   TEXT NOT NULL
      );
      CREATE INDEX idx_email_digest_batches_window ON email_digest_batches(window_key);

      ALTER TABLE email_items ADD COLUMN digest_pending_rounds INTEGER NOT NULL DEFAULT 0;
    `);
  },
};
