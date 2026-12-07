import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration074RebuildActiveSessionIndexAndIndexMessageCache: Migration = {
  version: 74,
  name: 'session-index-and-message-cache-index',
  up(db: Database.Database) {
    db.exec(`
      DROP INDEX IF EXISTS idx_sessions_unique_active;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_unique_active
      ON sessions(
        agent_group_id,
        COALESCE(messaging_group_id, ''),
        COALESCE(thread_id, '')
      )
      WHERE status = 'active' AND logical_channel_id IS NULL;

      CREATE INDEX IF NOT EXISTS idx_message_cache_timestamp
      ON message_cache(timestamp);
    `);
  },
};
