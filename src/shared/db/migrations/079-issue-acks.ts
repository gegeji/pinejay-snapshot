import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration079CreateIssueAcks: Migration = {
  version: 79,
  name: 'issue-acks',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS issue_acks (
        issue_key TEXT PRIMARY KEY,
        until TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_issue_acks_until ON issue_acks(until);
    `);
  },
};
