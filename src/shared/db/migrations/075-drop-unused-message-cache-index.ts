import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration075DropMessageCacheTimestampIndex: Migration = {
  version: 75,
  name: 'drop-unused-message-cache-index',
  up(db: Database.Database) {
    db.exec(`DROP INDEX IF EXISTS idx_message_cache_timestamp;`);
  },
};
