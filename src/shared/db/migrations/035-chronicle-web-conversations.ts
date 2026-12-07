import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration035CreateChronicleWebConversations: Migration = {
  version: 35,
  name: 'chronicle-web-conversations',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS chronicle_web_conversations (
        thread_id      TEXT PRIMARY KEY,
        title          TEXT,
        created_at     TEXT NOT NULL,
        last_active_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chronicle_web_conversations_recency
        ON chronicle_web_conversations(last_active_at DESC);
    `);
  },
};
