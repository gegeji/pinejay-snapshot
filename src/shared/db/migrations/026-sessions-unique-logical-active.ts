import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration026AddUniqueActiveLogicalSessionIndex: Migration = {
  version: 26,
  name: 'sessions-unique-logical-active',
  up(db: Database.Database) {
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_unique_logical_active
      ON sessions(agent_group_id, logical_channel_id)
      WHERE status = 'active' AND logical_channel_id IS NOT NULL;
    `);
  },
};
