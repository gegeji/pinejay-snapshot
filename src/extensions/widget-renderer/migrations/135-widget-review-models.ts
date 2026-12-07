import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

const ROUTES = "'codex-oauth', 'codex-api', 'claude-oauth', 'claude-api'";

export const migration135AddWidgetReviewModels: Migration = {
  version: 135,
  name: 'widget-review-models',
  up: (db: Database.Database) => {
    db.exec(`
      ALTER TABLE widget_visual_reviews
        ADD COLUMN reviewer_route TEXT CHECK (reviewer_route IS NULL OR reviewer_route IN (${ROUTES}));
      ALTER TABLE widget_visual_reviews ADD COLUMN reviewer_model TEXT;
      ALTER TABLE widget_visual_reviews
        ADD COLUMN author_route TEXT CHECK (author_route IS NULL OR author_route IN (${ROUTES}));
      ALTER TABLE widget_visual_reviews ADD COLUMN author_model TEXT;
    `);
  },
};
