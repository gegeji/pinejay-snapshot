import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration064AddWidgetMarkerVerifications: Migration = {
  version: 64,
  name: 'widget-marker-verifications',
  up: (db: Database.Database) => {
    db.exec(`
      ALTER TABLE widgets ADD COLUMN html_revision INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE widgets ADD COLUMN png_cached_html_revision INTEGER;
      ALTER TABLE widgets ADD COLUMN png_cached_state_version INTEGER;

      CREATE TABLE widget_marker_verifications (
        id                 INTEGER PRIMARY KEY AUTOINCREMENT,
        widget_id          TEXT NOT NULL REFERENCES widgets(id),
        html_revision      INTEGER NOT NULL,
        state_version      INTEGER NOT NULL,
        status             TEXT NOT NULL
          CHECK (status IN ('pass', 'fail', 'cannot-determine')),
        receipt_json       TEXT NOT NULL,
        created_at         INTEGER NOT NULL
      );

      CREATE INDEX widget_marker_verifications_current
        ON widget_marker_verifications(
          widget_id,
          html_revision,
          state_version,
          created_at DESC
        );
    `);
  },
};
