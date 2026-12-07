import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration088CreateMountPlanCutover: Migration = {
  version: 88,
  name: 'mount-plan-cutover',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mount_plan_cutover (
        agent_group_id TEXT NOT NULL REFERENCES agent_groups(id) ON DELETE CASCADE,
        category       TEXT NOT NULL,
        switched_at    TEXT NOT NULL,
        PRIMARY KEY (agent_group_id, category)
      );
    `);
  },
};
