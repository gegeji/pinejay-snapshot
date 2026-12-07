import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration118AddReviewRunReport: Migration = {
  version: 118,
  name: 'review-run-report',
  up(db) {
    db.exec(`
      ALTER TABLE review_runs ADD COLUMN report_json TEXT;
      ALTER TABLE review_runs ADD COLUMN closed_without_report_at TEXT;
    `);
  },
};
