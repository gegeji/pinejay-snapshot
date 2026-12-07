import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration022SeedCodexOutlet: Migration = {
  version: 22,
  name: 'codex-outlet',
  up: (db: Database.Database) => {
    db.prepare(
      `INSERT OR IGNORE INTO api_outlets
         (id, name, upstream, auth_env_var, protocol_family, rpm_limit, fallback_outlet_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
    ).run(
      'codex-main',
      'OpenAI Codex (main pool)',
      'https://api.openai.com',
      'OPENAI_API_KEY',
      'openai',
      100,
      new Date().toISOString(),
    );
  },
};
