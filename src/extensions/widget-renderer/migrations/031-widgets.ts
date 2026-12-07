import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration031CreateWidgets: Migration = {
  version: 31,
  name: 'widgets',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE widgets (
        id                     TEXT PRIMARY KEY,
        created_by_session     TEXT,
        created_by_agent_group TEXT NOT NULL,
        created_at             INTEGER NOT NULL,
        title                  TEXT,
        description            TEXT,
        html                   TEXT NOT NULL DEFAULT '',
        is_streaming           INTEGER NOT NULL DEFAULT 1,
        finalized_at           INTEGER,
        state_json             TEXT,
        state_version          INTEGER NOT NULL DEFAULT 0,
        last_updated_at        INTEGER
      );
      CREATE INDEX widgets_created_by_agent_group
        ON widgets(created_by_agent_group, created_at DESC);
      CREATE INDEX widgets_session
        ON widgets(created_by_session)
        WHERE created_by_session IS NOT NULL;
    `);
  },
};
