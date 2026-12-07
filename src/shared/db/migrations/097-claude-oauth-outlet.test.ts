import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initDb } from '../connection.js';
import { runMigrations } from './index.js';

describe('migration097 claude oauth outlet', () => {
  beforeEach(() => {
    initDb(':memory:');
    runMigrations(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('adds an independent upstream auth shape and seeds the bearer outlet', () => {
    const columns = getDb().prepare("PRAGMA table_info('api_outlets')").all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toContain('upstream_auth');

    const row = getDb()
      .prepare(
        `SELECT upstream, auth_env_var, protocol_family, upstream_auth
         FROM api_outlets WHERE id = 'claude-oauth'`,
      )
      .get() as {
      upstream: string;
      auth_env_var: string;
      protocol_family: string;
      upstream_auth: string;
    };
    expect(row).toEqual({
      upstream: 'https://api.anthropic.com',
      auth_env_var: 'CLAUDE_CODE_OAUTH_TOKEN',
      protocol_family: 'anthropic',
      upstream_auth: 'bearer',
    });
  });
});
