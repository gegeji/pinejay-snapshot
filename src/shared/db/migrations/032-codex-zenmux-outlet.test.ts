import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { runMigrations } from './index.js';
import { migration032UpsertCodexZenmuxOutlet } from './032-codex-zenmux-outlet.js';

describe('migration 032 — codex-zenmux outlet', () => {
  it('seeds an OpenAI-protocol outlet that routes through ZenMux', () => {
    const db = new Database(':memory:');
    runMigrations(db);

    const row = db
      .prepare(
        `SELECT id, name, upstream, auth_env_var, protocol_family, rpm_limit, fallback_outlet_id
         FROM api_outlets WHERE id = 'codex-zenmux'`,
      )
      .get() as
      | {
          id: string;
          name: string;
          upstream: string;
          auth_env_var: string;
          protocol_family: string;
          rpm_limit: number | null;
          fallback_outlet_id: string | null;
        }
      | undefined;

    expect(row).toBeDefined();
    expect(row).toMatchObject({
      id: 'codex-zenmux',
      auth_env_var: 'ZENMUX_API_KEY',
      protocol_family: 'openai',
      upstream: 'https://zenmux.ai/api',
      rpm_limit: null,
      fallback_outlet_id: null,
    });
  });

  it('is idempotent — running the migration body twice does not duplicate the outlet', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    migration032UpsertCodexZenmuxOutlet.up(db);
    migration032UpsertCodexZenmuxOutlet.up(db);

    const count = (db.prepare(`SELECT COUNT(*) AS n FROM api_outlets WHERE id = 'codex-zenmux'`).get() as { n: number })
      .n;
    expect(count).toBe(1);
  });
});
