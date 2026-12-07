import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration018CreateMessageCache: Migration = {
  version: 18,
  name: 'message-cache',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS message_cache (
        channel_type        TEXT NOT NULL,
        platform_id         TEXT NOT NULL,
        thread_id           TEXT,
        platform_message_id TEXT NOT NULL,
        sender              TEXT,
        text                TEXT,
        direction           TEXT NOT NULL CHECK(direction IN ('inbound', 'outbound')),
        timestamp           TEXT NOT NULL,
        PRIMARY KEY(channel_type, platform_id, thread_id, platform_message_id)
      );
    `);
  },
};
