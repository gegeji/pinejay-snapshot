import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration067AddWidgetMapReviewViews: Migration = {
  version: 67,
  name: 'widget-map-review-views',
  up: (db: Database.Database) => {
    db.exec(`
      ALTER TABLE widget_screenshot_captures ADD COLUMN review_kind TEXT NOT NULL DEFAULT 'standard'
        CHECK (review_kind IN ('standard', 'map-overview', 'map-detail'));
      ALTER TABLE widget_screenshot_captures ADD COLUMN map_content_sha256 TEXT;
      ALTER TABLE widget_screenshot_captures ADD COLUMN map_camera_json TEXT;

      CREATE INDEX widget_screenshot_captures_map_views
        ON widget_screenshot_captures(
          widget_id,
          html_revision,
          map_content_sha256,
          review_kind,
          captured_at DESC
        );
    `);
  },
};
