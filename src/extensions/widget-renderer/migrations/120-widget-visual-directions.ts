import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration120AddWidgetVisualDirections: Migration = {
  version: 120,
  name: 'widget-visual-directions',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE widget_direction_choices (
        id              TEXT PRIMARY KEY,
        agent_group_id  TEXT NOT NULL,
        seed            TEXT NOT NULL UNIQUE,
        candidates_json TEXT NOT NULL,
        selected_index  INTEGER NOT NULL,
        created_at      INTEGER NOT NULL
      );

      ALTER TABLE widgets ADD COLUMN direction_json TEXT;

      ALTER TABLE widget_screenshot_captures ADD COLUMN theme TEXT NOT NULL DEFAULT 'latte';

      ALTER TABLE widget_visual_reviews ADD COLUMN dark_screenshot_id TEXT REFERENCES widget_screenshot_captures(id);
      ALTER TABLE widget_visual_reviews ADD COLUMN design_layer_json TEXT;
    `);
  },
};
