import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration081CreateUsageTurnModels: Migration = {
  version: 81,
  name: 'usage-turn-models',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS usage_turn_models (
        usage_uuid         TEXT NOT NULL,
        model_id           TEXT NOT NULL,
        tokens_in          INTEGER,
        tokens_out         INTEGER,
        cache_read_tokens  INTEGER,
        cache_write_tokens INTEGER,
        cost_usd           REAL,
        PRIMARY KEY (usage_uuid, model_id)
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_usage_turn_models_model ON usage_turn_models(model_id)`);
  },
};
