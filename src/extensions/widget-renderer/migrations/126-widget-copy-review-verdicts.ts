import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration126AddWidgetCopyReviewVerdicts: Migration = {
  version: 126,
  name: 'widget-copy-review-verdicts',
  up: (db: Database.Database) => {
    db.exec(`
      ALTER TABLE widget_visual_reviews
        ADD COLUMN copy_status TEXT CHECK (copy_status IS NULL OR copy_status IN ('pass', 'revise'));
      ALTER TABLE widget_visual_reviews ADD COLUMN copy_justification TEXT;
    `);
  },
};
