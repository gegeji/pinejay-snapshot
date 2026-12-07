import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration136ReplaceWidgetDirectionsWithStyleSets: Migration = {
  version: 136,
  name: 'widget-style-sets',
  up: (db: Database.Database) => {
    db.exec(`
      DROP TABLE IF EXISTS widget_direction_draws;
      DROP TABLE IF EXISTS widget_direction_choices;
      ALTER TABLE widgets DROP COLUMN direction_json;
      ALTER TABLE widgets DROP COLUMN direction_constraints_json;

      CREATE TABLE widget_style_draws (
        id                TEXT PRIMARY KEY,
        agent_group_id    TEXT NOT NULL,
        seed              TEXT NOT NULL UNIQUE,
        topic             TEXT NOT NULL,
        category          TEXT NOT NULL,
        style_set_id      TEXT NOT NULL,
        variant_id        TEXT,
        redraw_of         TEXT REFERENCES widget_style_draws(id),
        design_case_json  TEXT,
        case_submitted_at INTEGER,
        rulings_json      TEXT,
        ruled_by_route    TEXT,
        ruled_by_model    TEXT,
        ruled_at          INTEGER,
        created_at        INTEGER NOT NULL,
        updated_at        INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX idx_widget_style_draws_redraw ON widget_style_draws(redraw_of) WHERE redraw_of IS NOT NULL;

      CREATE TABLE widget_style_checks (
        id            TEXT PRIMARY KEY,
        widget_id     TEXT NOT NULL REFERENCES widgets(id),
        html_revision INTEGER NOT NULL,
        passed        INTEGER NOT NULL CHECK (passed IN (0, 1)),
        results_json  TEXT NOT NULL,
        created_at    INTEGER NOT NULL
      );
      CREATE INDEX idx_widget_style_checks_widget ON widget_style_checks(widget_id, created_at);

      ALTER TABLE widgets ADD COLUMN style_json TEXT;
      ALTER TABLE widgets ADD COLUMN design_case_json TEXT;
      ALTER TABLE widgets ADD COLUMN bold_move_dropped INTEGER NOT NULL DEFAULT 0;
    `);
  },
};
