import type { FeedMigration } from './index.js';
export const migration016AddReadingPreferences: FeedMigration = {
  version: 16,
  name: 'reading-preferences',
  up(db) {
    db.exec(`
      CREATE TABLE feed_article_extractions (item_id INTEGER PRIMARY KEY REFERENCES feed_items(id), source_version TEXT NOT NULL, url TEXT NOT NULL, raw_body TEXT NOT NULL, text TEXT NOT NULL, version TEXT NOT NULL, fetched_at TEXT NOT NULL);
      CREATE TABLE feed_preferences (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('topic','source')), object TEXT NOT NULL, choice TEXT NOT NULL CHECK(choice IN ('more','less','stop')), created_at TEXT NOT NULL, revoked_at TEXT);
      CREATE UNIQUE INDEX idx_feed_preference_active ON feed_preferences(user_id,scope,object) WHERE revoked_at IS NULL;
      CREATE TABLE feed_article_evaluations (user_id TEXT NOT NULL, document_id TEXT NOT NULL, ordinal INTEGER NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT, PRIMARY KEY(user_id,document_id,ordinal));
      CREATE TABLE email_reminder_preferences (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('sender','category')), object TEXT NOT NULL, choice TEXT NOT NULL CHECK(choice IN ('urgent','digest','mute')), created_at TEXT NOT NULL, revoked_at TEXT);
      CREATE UNIQUE INDEX idx_email_reminder_active ON email_reminder_preferences(user_id,scope,object) WHERE revoked_at IS NULL;
      ALTER TABLE email_items ADD COLUMN urgent_platform_message_id TEXT;
      ALTER TABLE email_items ADD COLUMN user_category TEXT;
    `);
  },
};
