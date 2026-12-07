import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration128CreateWidgetDirectionDraws: Migration = {
  version: 128,
  name: 'widget-direction-draws',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE widget_direction_draws (
        id               TEXT PRIMARY KEY,
        agent_group_id   TEXT NOT NULL,
        seed             TEXT NOT NULL UNIQUE,
        topic            TEXT NOT NULL,
        serious_data     INTEGER NOT NULL DEFAULT 0,
        drawn_json       TEXT NOT NULL,
        veto_json        TEXT,
        constraints_json TEXT NOT NULL,
        direction_json   TEXT,
        created_at       INTEGER NOT NULL,
        updated_at       INTEGER NOT NULL
      );

      ALTER TABLE widgets ADD COLUMN direction_constraints_json TEXT;
    `);
  },
};
