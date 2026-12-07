import type { Migration } from './index.js';
export const migration129CreateWorkItemReviews: Migration = {
  version: 129,
  name: 'work-item-reviews',
  up(db) {
    db.exec(`CREATE TABLE work_item_reviews (
      id TEXT PRIMARY KEY, item_id TEXT NOT NULL, started_at TEXT NOT NULL,
      finished_at TEXT, task_finished_at TEXT, status TEXT NOT NULL,
      session_id TEXT, task_id TEXT, bundle_json TEXT NOT NULL,
      verdict TEXT, error TEXT
    );
    CREATE INDEX work_item_reviews_history ON work_item_reviews(item_id, started_at DESC);
    CREATE INDEX work_item_reviews_started ON work_item_reviews(started_at);
    CREATE UNIQUE INDEX work_item_reviews_running ON work_item_reviews(item_id) WHERE task_finished_at IS NULL;`);
  },
};
