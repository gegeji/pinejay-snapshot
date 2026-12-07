import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration097AddUpstreamAuthAndSeedClaudeOauthOutlet: Migration = {
  version: 97,
  name: 'claude-oauth-outlet',
  up: (db: Database.Database) => {
    db.exec(`
      ALTER TABLE api_outlets
        ADD COLUMN upstream_auth TEXT NOT NULL DEFAULT 'protocol-default';
    `);

    db.prepare(
      `INSERT INTO api_outlets
         (id, name, upstream, auth_env_var, protocol_family, rpm_limit,
          fallback_outlet_id, created_at, upstream_auth)
       VALUES
         ('claude-oauth', 'Claude subscription OAuth', 'https://api.anthropic.com',
          'CLAUDE_CODE_OAUTH_TOKEN', 'anthropic', NULL, NULL, ?, 'bearer')
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         upstream = excluded.upstream,
         auth_env_var = excluded.auth_env_var,
         protocol_family = excluded.protocol_family,
         rpm_limit = excluded.rpm_limit,
         fallback_outlet_id = excluded.fallback_outlet_id,
         upstream_auth = excluded.upstream_auth`,
    ).run(new Date().toISOString());
  },
};
