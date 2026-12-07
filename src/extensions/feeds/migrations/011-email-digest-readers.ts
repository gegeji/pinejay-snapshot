import type { FeedMigration } from './index.js';

export const migration011CreateEmailDigestReaders: FeedMigration = {
  version: 11,
  name: 'email-digest-readers',
  up(db) {
    db.exec(`
      CREATE TABLE email_digest_readers (
        id                 TEXT PRIMARY KEY,
        logical_channel_id TEXT NOT NULL,
        content_md         TEXT NOT NULL,
        cards_json         TEXT NOT NULL,
        created_at         TEXT NOT NULL
      );
      CREATE INDEX idx_email_digest_readers_created_at ON email_digest_readers(datetime(created_at), id);
    `);
  },
};
