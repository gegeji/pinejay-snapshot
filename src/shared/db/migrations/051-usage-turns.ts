import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration051CreateUsageTurns: Migration = {
  version: 51,
  name: 'usage-turns',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS usage_turns (
        id             INTEGER PRIMARY KEY,
        usage_uuid     TEXT NOT NULL UNIQUE,
        created_at     TEXT NOT NULL,
        agent_group_id TEXT NOT NULL,
        session_id     TEXT NOT NULL,
        turn_id        TEXT,
        kind           TEXT,
        channel        TEXT,
        provider       TEXT,
        model_id       TEXT,
        tokens_in      INTEGER,
        tokens_out     INTEGER,
        cost_usd       REAL,
        cost_estimated INTEGER NOT NULL DEFAULT 0,
        usage_json     TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_usage_group_time ON usage_turns(agent_group_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_usage_time ON usage_turns(created_at DESC);
    `);
  },
};
