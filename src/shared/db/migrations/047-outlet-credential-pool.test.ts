import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { closeDb, getDb, initTestDb, runMigrations } from '../index.js';
import { migration047CreateOutletCredentialPool } from './047-outlet-credential-pool.js';

beforeEach(() => {
  initTestDb();
  runMigrations(getDb());
});

afterEach(() => {
  closeDb();
});

describe('migration 047: outlet-credential-pool', () => {
  it('creates the api_outlet_credentials table with expected columns', () => {
    const cols = getDb().prepare("PRAGMA table_info('api_outlet_credentials')").all() as Array<{ name: string }>;
    const names = cols.map((c) => c.name).sort();
    expect(names).toEqual(['created_at', 'env_var', 'id', 'outlet_id'].sort());
  });

  it('starts empty — no seed rows (pool membership is opt-in per outlet)', () => {
    const count = (getDb().prepare('SELECT COUNT(*) AS n FROM api_outlet_credentials').get() as { n: number }).n;
    expect(count).toBe(0);
  });

  it('allows multiple credential rows per outlet', () => {
    const db = getDb();
    const ts = new Date().toISOString();
    db.prepare(`INSERT INTO api_outlet_credentials (id, outlet_id, env_var, created_at) VALUES (?, ?, ?, ?)`).run(
      'c1',
      'zenmux',
      'ZENMUX_API_KEY_2',
      ts,
    );
    db.prepare(`INSERT INTO api_outlet_credentials (id, outlet_id, env_var, created_at) VALUES (?, ?, ?, ?)`).run(
      'c2',
      'zenmux',
      'ZENMUX_API_KEY_3',
      ts,
    );

    const rows = db
      .prepare('SELECT env_var FROM api_outlet_credentials WHERE outlet_id = ? ORDER BY env_var')
      .all('zenmux') as Array<{ env_var: string }>;
    expect(rows.map((r) => r.env_var)).toEqual(['ZENMUX_API_KEY_2', 'ZENMUX_API_KEY_3']); // gitleaks:allow -- Synthetic fixture or example; no live credential.
  });

  it('enforces UNIQUE(outlet_id, env_var) — duplicate env var for the same outlet throws', () => {
    const db = getDb();
    const ts = new Date().toISOString();
    db.prepare(`INSERT INTO api_outlet_credentials (id, outlet_id, env_var, created_at) VALUES (?, ?, ?, ?)`).run(
      'c1',
      'zenmux',
      'ZENMUX_API_KEY_2',
      ts,
    );

    expect(() =>
      db
        .prepare(`INSERT INTO api_outlet_credentials (id, outlet_id, env_var, created_at) VALUES (?, ?, ?, ?)`)
        .run('c2', 'zenmux', 'ZENMUX_API_KEY_2', ts),
    ).toThrow();
  });

  it('is idempotent — running the migration body twice does not throw or duplicate rows', () => {
    migration047CreateOutletCredentialPool.up(getDb());
    migration047CreateOutletCredentialPool.up(getDb());
    const count = (getDb().prepare('SELECT COUNT(*) AS n FROM api_outlet_credentials').get() as { n: number }).n;
    expect(count).toBe(0);
  });
});
