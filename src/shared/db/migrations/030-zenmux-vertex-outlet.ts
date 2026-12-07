import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration030UpsertZenmuxVertexOutlet: Migration = {
  version: 30,
  name: 'zenmux-vertex-outlet',
  up: (db: Database.Database) => {
    db.prepare(
      `INSERT INTO api_outlets
         (id, name, upstream, auth_env_var, protocol_family, rpm_limit, fallback_outlet_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT(id) DO UPDATE SET
         name            = excluded.name,
         upstream        = excluded.upstream,
         auth_env_var    = excluded.auth_env_var,
         protocol_family = excluded.protocol_family`,
    ).run(
      'zenmux-vertex',
      'ZenMux Vertex (Gemini)',
      'https://zenmux.ai/api/vertex-ai',
      'ZENMUX_API_KEY',
      'google',
      null,
      new Date().toISOString(),
    );
  },
};
