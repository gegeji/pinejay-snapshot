import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration066CreateWidgetRouteVerifications: Migration = {
  version: 66,
  name: 'widget-route-verifications',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE widget_route_verifications (
        id                 INTEGER PRIMARY KEY AUTOINCREMENT,
        widget_id          TEXT NOT NULL REFERENCES widgets(id),
        html_revision      INTEGER NOT NULL,
        state_version      INTEGER NOT NULL,
        status             TEXT NOT NULL
          CHECK (status IN ('pass', 'fail', 'cannot-determine')),
        receipt_json       TEXT NOT NULL,
        created_at         INTEGER NOT NULL
      );

      CREATE INDEX widget_route_verifications_current
        ON widget_route_verifications(
          widget_id,
          html_revision,
          state_version,
          created_at DESC
        );
    `);
  },
};
