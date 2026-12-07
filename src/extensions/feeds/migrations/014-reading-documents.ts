import type { FeedMigration } from './index.js';
export const migration014AddReadingDocuments: FeedMigration = {
  version: 14,
  name: 'reading-documents',
  up(db) {
    db.exec(`
      ALTER TABLE feed_briefings ADD COLUMN reading_id TEXT;
      ALTER TABLE feed_briefings ADD COLUMN document_json TEXT;
      ALTER TABLE email_digest_readers ADD COLUMN source_key TEXT;
      ALTER TABLE email_digest_readers ADD COLUMN document_json TEXT;
      CREATE UNIQUE INDEX idx_email_reader_source_key ON email_digest_readers(source_key);
      CREATE TABLE feed_reading_messages (
        document_id TEXT NOT NULL,
        platform_id TEXT NOT NULL, message_id TEXT NOT NULL, thread_id TEXT,
        position_json TEXT NOT NULL, PRIMARY KEY(platform_id, message_id)
      );
      CREATE TABLE email_reading_messages (
        document_id TEXT NOT NULL REFERENCES email_digest_readers(id),
        platform_id TEXT NOT NULL, message_id TEXT NOT NULL, thread_id TEXT,
        position_json TEXT NOT NULL, PRIMARY KEY(platform_id, message_id)
      );
      CREATE TABLE email_digest_operations (id TEXT PRIMARY KEY, payload_hash TEXT NOT NULL, document_id TEXT, coverage_json TEXT NOT NULL, delivered_at TEXT);
      CREATE TABLE feed_briefing_items (
        briefing_id INTEGER NOT NULL REFERENCES feed_briefings(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL, item_id INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL, PRIMARY KEY(briefing_id, ordinal), UNIQUE(briefing_id, item_id)
      );
    `);
  },
};
