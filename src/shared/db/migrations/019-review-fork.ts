import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration019AddReviewForkSettings: Migration = {
  version: 19,
  name: 'review-fork',
  up(db: Database.Database): void {
    db.exec(`
      ALTER TABLE sessions
        ADD COLUMN review_triggered_at TEXT;

      ALTER TABLE agent_groups
        ADD COLUMN review_fork_enabled INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE agent_groups
        ADD COLUMN review_fork_idle_seconds INTEGER NOT NULL DEFAULT 300;
      ALTER TABLE agent_groups
        ADD COLUMN review_fork_timeout_seconds INTEGER NOT NULL DEFAULT 90;
      ALTER TABLE agent_groups
        ADD COLUMN review_fork_max_iterations INTEGER NOT NULL DEFAULT 16;
      ALTER TABLE agent_groups
        ADD COLUMN review_fork_max_patch_lines INTEGER NOT NULL DEFAULT 200;
      ALTER TABLE agent_groups
        ADD COLUMN review_fork_max_tokens INTEGER NOT NULL DEFAULT 50000;
      ALTER TABLE agent_groups
        ADD COLUMN review_snapshot_retention_days INTEGER NOT NULL DEFAULT 30;
    `);
  },
};
