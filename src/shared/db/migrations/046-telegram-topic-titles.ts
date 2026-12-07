import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration046CreateTelegramTopicTitles: Migration = {
  version: 46,
  name: 'telegram-topic-titles',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS telegram_topic_titles (
        thread_id  TEXT PRIMARY KEY,
        title      TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  },
};
