import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration092AddReviewNotifySwitch: Migration = {
  version: 92,
  name: 'review-notify-enabled',
  up(db: Database.Database): void {
    const existing = new Set(
      (db.prepare('PRAGMA table_info(agent_groups)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!existing.has('review_notify_enabled')) {
      db.exec('ALTER TABLE agent_groups ADD COLUMN review_notify_enabled INTEGER NOT NULL DEFAULT 1');
    }
  },
};
