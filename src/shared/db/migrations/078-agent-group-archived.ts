import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration078AddAgentGroupArchivedAt: Migration = {
  version: 78,
  name: 'agent-group-archived',
  up(db: Database.Database) {
    db.exec(`
      ALTER TABLE agent_groups ADD COLUMN archived_at TEXT;
    `);
  },
};
