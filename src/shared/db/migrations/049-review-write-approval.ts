import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration049AddReviewWriteApprovalSwitch: Migration = {
  version: 49,
  name: 'review-write-approval',
  up(db: Database.Database): void {
    const existing = new Set(
      (db.prepare('PRAGMA table_info(agent_groups)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!existing.has('review_write_approval_enabled')) {
      db.exec('ALTER TABLE agent_groups ADD COLUMN review_write_approval_enabled INTEGER NOT NULL DEFAULT 0');
    }
  },
};
