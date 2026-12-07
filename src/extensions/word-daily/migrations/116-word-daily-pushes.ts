import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration116CreateWordDailyPushes: Migration = {
  version: 116,
  name: 'word-daily-pushes',
  up(db) {
    db.exec(`
      CREATE TABLE word_daily_batches (
        date TEXT PRIMARY KEY,
        origin TEXT NOT NULL CHECK (origin IN ('queued', 'legacy-import')),
        target_channel_id TEXT,
        agent_group_id TEXT,
        session_id TEXT,
        message_ids_json TEXT,
        item_count INTEGER NOT NULL CHECK (item_count >= 0),
        queued_at TEXT NOT NULL
      );
      CREATE TABLE word_daily_items (
        date TEXT NOT NULL REFERENCES word_daily_batches(date) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
        item_key TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('ai', 'eudic')),
        PRIMARY KEY (date, ordinal)
      );
      CREATE INDEX idx_word_daily_items_key ON word_daily_items(item_key);
    `);
  },
};
