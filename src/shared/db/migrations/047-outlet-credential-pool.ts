import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration047CreateOutletCredentialPool: Migration = {
  version: 47,
  name: 'outlet-credential-pool',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS api_outlet_credentials (
        id         TEXT PRIMARY KEY,
        outlet_id  TEXT NOT NULL REFERENCES api_outlets(id),
        env_var    TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_api_outlet_credentials_unique
        ON api_outlet_credentials(outlet_id, env_var);
    `);
  },
};
