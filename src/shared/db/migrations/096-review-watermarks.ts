import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration096AddReviewAnalyzedAndAppliedSeq: Migration = {
  version: 96,
  name: 'review-watermarks',
  up(db: Database.Database): void {
    const existing = new Set(
      (db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map((column) => column.name),
    );
    if (!existing.has('review_analyzed_seq')) {
      db.exec('ALTER TABLE sessions ADD COLUMN review_analyzed_seq INTEGER');
    }
    if (!existing.has('review_applied_seq')) {
      db.exec('ALTER TABLE sessions ADD COLUMN review_applied_seq INTEGER');
    }

    db.exec(`
      UPDATE sessions
      SET review_analyzed_seq = COALESCE(review_analyzed_seq, review_last_seq),
          review_applied_seq = COALESCE(review_applied_seq, review_last_seq)
      WHERE review_last_seq IS NOT NULL
        AND (review_analyzed_seq IS NULL OR review_applied_seq IS NULL)
    `);
  },
};
