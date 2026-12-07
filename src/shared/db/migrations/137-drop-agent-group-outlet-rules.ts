import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration137DropAgentGroupOutletRules: Migration = {
  version: 137,
  name: 'drop-agent-group-outlet-rules',
  up(db: Database.Database) {
    db.exec('DROP TABLE IF EXISTS agent_group_outlet_rules');
  },
};
