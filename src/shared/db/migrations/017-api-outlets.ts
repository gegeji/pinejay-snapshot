import type Database from 'better-sqlite3';

import { credentialProviders } from '../../credentials/credential-providers.js';
import type { Migration } from './index.js';

export const migration017CreateApiOutletsAndGroupRules: Migration = {
  version: 17,
  name: 'api-outlets',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS api_outlets (
        id                 TEXT PRIMARY KEY,
        name               TEXT NOT NULL,
        upstream           TEXT NOT NULL,
        auth_env_var       TEXT NOT NULL,
        protocol_family    TEXT NOT NULL,
        rpm_limit          INTEGER,
        fallback_outlet_id TEXT REFERENCES api_outlets(id),
        created_at         TEXT NOT NULL
      );
    `);

    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_group_outlet_rules (
        id               TEXT PRIMARY KEY,
        agent_group_id   TEXT NOT NULL REFERENCES agent_groups(id),
        message_kind     TEXT,
        outlet_id        TEXT NOT NULL REFERENCES api_outlets(id),
        created_at       TEXT NOT NULL
      );
      -- SQLite treats NULLs as distinct in UNIQUE; COALESCE makes rules with
      -- message_kind IS NULL collide.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_group_outlet_rules_unique
        ON agent_group_outlet_rules(agent_group_id, COALESCE(message_kind, ''));
    `);

    const insert = db.prepare(
      `INSERT OR IGNORE INTO api_outlets
         (id, name, upstream, auth_env_var, protocol_family, rpm_limit, fallback_outlet_id, created_at)
       VALUES (@id, @name, @upstream, @auth_env_var, @protocol_family, NULL, NULL, @created_at)`,
    );
    const now = new Date().toISOString();
    for (const [id, provider] of Object.entries(credentialProviders)) {
      insert.run({
        id,
        name: id,
        upstream: provider.upstream,
        auth_env_var: provider.auth.envVar,
        protocol_family: 'anthropic',
        created_at: now,
      });
    }
  },
};
