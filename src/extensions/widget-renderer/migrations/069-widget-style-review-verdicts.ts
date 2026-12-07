import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration069AddWidgetStyleReviewVerdicts: Migration = {
  version: 69,
  name: 'widget-style-review-verdicts',
  up: (db: Database.Database) => {
    db.exec(`
      ALTER TABLE widget_visual_reviews
        ADD COLUMN observed_kind TEXT NOT NULL DEFAULT 'unknown';
      ALTER TABLE widget_visual_reviews
        ADD COLUMN kind_matches_declared INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE widget_visual_reviews
        ADD COLUMN kind_justification TEXT NOT NULL DEFAULT 'Legacy review predates explicit kind classification.';
      ALTER TABLE widget_visual_reviews
        ADD COLUMN style_status TEXT NOT NULL DEFAULT 'pass' CHECK (style_status IN ('pass', 'revise'));
      ALTER TABLE widget_visual_reviews
        ADD COLUMN alma_like_composition INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE widget_visual_reviews
        ADD COLUMN style_justification TEXT NOT NULL DEFAULT 'Legacy review predates explicit style classification.';
    `);
  },
};
