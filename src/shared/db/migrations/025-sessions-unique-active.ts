import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration025AddUniqueActiveSessionIndex: Migration = {
  version: 25,
  name: 'sessions-unique-active',
  up(db: Database.Database) {
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_unique_active
      ON sessions(
        agent_group_id,
        COALESCE(messaging_group_id, ''),
        COALESCE(thread_id, '')
      )
      WHERE status = 'active';
    `);
  },
};
