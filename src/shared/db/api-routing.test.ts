import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { closeDb, getDb } from './index.js';
import { loadOutletRegistry, outletCredentialPool, type ApiOutlet } from './api-routing.js';
import { initMigratedTestDb } from './__tests__/migrated-test-db.js';

function outlet(id: string, overrides: Partial<ApiOutlet> = {}): ApiOutlet {
  return {
    id,
    upstream: `https://${id}.example/api`,
    authEnvVar: `${id.toUpperCase()}_KEY`,
    protocolFamily: 'anthropic',
    rpmLimit: null,
    fallbackOutletId: null,
    ...overrides,
  };
}

describe('outletCredentialPool', () => {
  it('returns a pool of one when no extra pool credentials are configured', () => {
    expect(outletCredentialPool(outlet('zenmux'))).toEqual(['ZENMUX_KEY']);
  });

  it('appends extra pool credentials after the primary authEnvVar, preserving order', () => {
    const o = outlet('zenmux', { poolCredentialEnvVars: ['ZENMUX_KEY_2', 'ZENMUX_KEY_3'] });
    expect(outletCredentialPool(o)).toEqual(['ZENMUX_KEY', 'ZENMUX_KEY_2', 'ZENMUX_KEY_3']);
  });

  it('de-dupes when a pool credential accidentally repeats the primary authEnvVar', () => {
    const o = outlet('zenmux', { poolCredentialEnvVars: ['ZENMUX_KEY', 'ZENMUX_KEY_2'] });
    expect(outletCredentialPool(o)).toEqual(['ZENMUX_KEY', 'ZENMUX_KEY_2']);
  });
});

describe('loadOutletRegistry', () => {
  beforeEach(() => {
    initMigratedTestDb();
  });

  afterEach(() => {
    closeDb();
  });

  it('reads seeded outlets from api_outlets and returns them keyed by id', () => {
    const reg = loadOutletRegistry(getDb());
    expect(reg.outlets.get('zenmux')?.upstream).toBe('https://zenmux.ai/api/anthropic');
    expect(reg.outlets.get('anthropic')?.upstream).toBe('https://api.anthropic.com');
    expect(reg.outlets.get('claude-oauth')).toMatchObject({
      upstream: 'https://api.anthropic.com',
      authEnvVar: 'CLAUDE_CODE_OAUTH_TOKEN',
      protocolFamily: 'anthropic',
      upstreamAuth: 'bearer',
    });
  });

  it('leaves poolCredentialEnvVars unset for an outlet with no api_outlet_credentials rows', () => {
    const reg = loadOutletRegistry(getDb());
    expect(reg.outlets.get('zenmux')?.poolCredentialEnvVars).toBeUndefined();
    expect(outletCredentialPool(reg.outlets.get('zenmux')!)).toEqual(['ZENMUX_API_KEY']);
  });

  it('reads api_outlet_credentials into poolCredentialEnvVars, in insertion order, scoped to the right outlet', () => {
    const db = getDb();
    const ts = new Date().toISOString();
    db.prepare(`INSERT INTO api_outlet_credentials (id, outlet_id, env_var, created_at) VALUES (?, ?, ?, ?)`).run(
      'c1',
      'zenmux',
      'ZENMUX_API_KEY_3',
      ts,
    );
    db.prepare(`INSERT INTO api_outlet_credentials (id, outlet_id, env_var, created_at) VALUES (?, ?, ?, ?)`).run(
      'c2',
      'zenmux',
      'ZENMUX_API_KEY_2',
      ts,
    );
    db.prepare(`INSERT INTO api_outlet_credentials (id, outlet_id, env_var, created_at) VALUES (?, ?, ?, ?)`).run(
      'c3',
      'anthropic',
      'ANTHROPIC_API_KEY_2',
      ts,
    );

    const reg = loadOutletRegistry(db);
    expect(reg.outlets.get('zenmux')?.poolCredentialEnvVars).toEqual(['ZENMUX_API_KEY_3', 'ZENMUX_API_KEY_2']); // gitleaks:allow -- Synthetic fixture or example; no live credential.
    expect(outletCredentialPool(reg.outlets.get('zenmux')!)).toEqual([
      'ZENMUX_API_KEY',
      'ZENMUX_API_KEY_3',
      'ZENMUX_API_KEY_2',
    ]);
    expect(reg.outlets.get('anthropic')?.poolCredentialEnvVars).toEqual(['ANTHROPIC_API_KEY_2']);
  });

  it('rejects an api_outlet_credentials row for a nonexistent outlet_id (FK enforced on the central DB)', () => {
    const db = getDb();
    const ts = new Date().toISOString();
    expect(() =>
      db
        .prepare(`INSERT INTO api_outlet_credentials (id, outlet_id, env_var, created_at) VALUES (?, ?, ?, ?)`)
        .run('c1', 'nonexistent-outlet', 'SOME_KEY', ts),
    ).toThrow(/FOREIGN KEY/);
  });

  it('keeps no container config table: group configuration lives only in configuration revisions', () => {
    const table = getDb()
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'container_configs'")
      .get();
    expect(table).toBeUndefined();
  });

  it('has no per-group outlet rule table: a runtime route names its own credentials', () => {
    const table = getDb()
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_group_outlet_rules'")
      .get();
    expect(table).toBeUndefined();
  });
});
