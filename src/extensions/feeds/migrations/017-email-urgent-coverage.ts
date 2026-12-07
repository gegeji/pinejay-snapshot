import type { FeedMigration } from './index.js';
export const migration017CreateEmailUrgentCoverage: FeedMigration = {
  version: 17,
  name: 'email-urgent-coverage',
  up(db) {
    db.exec(`
      CREATE TABLE email_urgent_batches (
        logical_channel_id TEXT NOT NULL,
        platform_message_id TEXT NOT NULL,
        source_ids_json TEXT NOT NULL,
        coverage_json TEXT NOT NULL,
        current_document_id TEXT,
        PRIMARY KEY(logical_channel_id,platform_message_id)
      );
      CREATE TABLE email_urgent_versions (
        document_id TEXT PRIMARY KEY REFERENCES email_digest_readers(id),
        logical_channel_id TEXT NOT NULL,
        platform_message_id TEXT NOT NULL,
        previous_document_id TEXT,
        coverage_json TEXT NOT NULL
      );
      CREATE TABLE email_digest_effects (
        operation_id TEXT NOT NULL REFERENCES email_digest_operations(id),
        effect_key TEXT NOT NULL,
        document_id TEXT REFERENCES email_digest_readers(id),
        notification_source_ids_json TEXT,
        delivered_at TEXT,
        PRIMARY KEY(operation_id,effect_key)
      );
    `);
  },
};
