import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration091AddSessionReviewLastSeq: Migration = {
  version: 91,
  name: 'review-content-watermark',
  up(db: Database.Database): void {
    const existing = new Set(
      (db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!existing.has('review_last_seq')) {
      db.exec('ALTER TABLE sessions ADD COLUMN review_last_seq INTEGER');
    }
  },
};
