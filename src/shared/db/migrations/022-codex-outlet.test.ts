import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb, runMigrations } from '../index.js';

beforeEach(() => {
  initTestDb();
  runMigrations(getDb());
});

afterEach(() => {
  closeDb();
});

describe('migration 022: codex outlet', () => {
  it('seeds an OpenAI-family codex-main outlet for credential-proxy routing', () => {
    const row = getDb()
      .prepare(
        `SELECT id, upstream, auth_env_var, protocol_family, rpm_limit, fallback_outlet_id
         FROM api_outlets
         WHERE id = 'codex-main'`,
      )
      .get() as
      | {
          id: string;
          upstream: string;
          auth_env_var: string;
          protocol_family: string;
          rpm_limit: number | null;
          fallback_outlet_id: string | null;
        }
      | undefined;

    expect(row).toEqual({
      id: 'codex-main',
      upstream: 'https://api.openai.com',
      auth_env_var: 'OPENAI_API_KEY',
      protocol_family: 'openai',
      rpm_limit: 100,
      fallback_outlet_id: null,
    });
  });
});
