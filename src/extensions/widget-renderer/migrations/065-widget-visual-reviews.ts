import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration065CreateWidgetVisualReviews: Migration = {
  version: 65,
  name: 'widget-visual-reviews',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE widget_screenshot_captures (
        id             TEXT PRIMARY KEY,
        widget_id      TEXT NOT NULL REFERENCES widgets(id),
        html_revision  INTEGER NOT NULL,
        state_version  INTEGER NOT NULL,
        png_sha256     TEXT NOT NULL,
        captured_at    INTEGER NOT NULL
      );

      CREATE INDEX widget_screenshot_captures_identity
        ON widget_screenshot_captures(
          widget_id,
          html_revision,
          state_version,
          captured_at DESC
        );

      CREATE TABLE widget_visual_reviews (
        id                         INTEGER PRIMARY KEY AUTOINCREMENT,
        screenshot_id              TEXT NOT NULL REFERENCES widget_screenshot_captures(id),
        widget_id                  TEXT NOT NULL REFERENCES widgets(id),
        html_revision              INTEGER NOT NULL,
        state_version              INTEGER NOT NULL,
        overall_status             TEXT NOT NULL CHECK (overall_status IN ('pass', 'revise')),
        design_status              TEXT NOT NULL CHECK (design_status IN ('pass', 'revise')),
        design_justification       TEXT NOT NULL,
        information_status         TEXT NOT NULL CHECK (information_status IN ('pass', 'revise')),
        information_justification  TEXT NOT NULL,
        aesthetics_status          TEXT NOT NULL CHECK (aesthetics_status IN ('pass', 'revise')),
        aesthetics_justification   TEXT NOT NULL,
        revision_instructions      TEXT,
        created_at                 INTEGER NOT NULL
      );

      CREATE INDEX widget_visual_reviews_current
        ON widget_visual_reviews(
          widget_id,
          html_revision,
          state_version,
          created_at DESC
        );
    `);
  },
};
