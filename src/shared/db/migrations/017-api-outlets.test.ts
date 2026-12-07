import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { closeDb, getDb, initTestDb, runMigrations } from '../index.js';
import { credentialProviders } from '../../credentials/credential-providers.js';
import { migration017CreateApiOutletsAndGroupRules } from './017-api-outlets.js';

beforeEach(() => {
  initTestDb();
  runMigrations(getDb());
});

afterEach(() => {
  closeDb();
});

describe('migration 017: api-outlets', () => {
  it('creates the api_outlets table with expected columns', () => {
    const cols = getDb().prepare("PRAGMA table_info('api_outlets')").all() as Array<{ name: string }>;
    const names = cols.map((c) => c.name).sort();
    expect(names).toEqual(
      [
        'auth_env_var',
        'created_at',
        'fallback_outlet_id',
        'id',
        'name',
        'protocol_family',
        'rpm_limit',
        'upstream',
        'upstream_auth',
      ].sort(),
    );
  });

  it('seeds api_outlets with the compile-time credentialProviders catalogue', () => {
    const rows = getDb()
      .prepare('SELECT id, upstream, auth_env_var, protocol_family FROM api_outlets ORDER BY id')
      .all() as Array<{ id: string; upstream: string; auth_env_var: string; protocol_family: string }>;
    const ids = rows.map((r) => r.id);
    expect(ids).toContain('anthropic');
    expect(ids).toContain('zenmux');

    const zenmux = rows.find((r) => r.id === 'zenmux')!;
    expect(zenmux.upstream).toBe('https://zenmux.ai/api/anthropic');
    expect(zenmux.auth_env_var).toBe('ZENMUX_API_KEY');
    expect(zenmux.protocol_family).toBe('anthropic');

    const anthropic = rows.find((r) => r.id === 'anthropic')!;
    expect(anthropic.upstream).toBe('https://api.anthropic.com');
    expect(anthropic.auth_env_var).toBe('ANTHROPIC_API_KEY');
    expect(anthropic.protocol_family).toBe('anthropic');
  });

  it('is idempotent — running the migration body twice does not throw or duplicate seed rows', () => {
    migration017CreateApiOutletsAndGroupRules.up(getDb());
    migration017CreateApiOutletsAndGroupRules.up(getDb());
    const count = (getDb().prepare('SELECT COUNT(*) AS n FROM api_outlets').get() as { n: number }).n;
    expect(count).toBe(5);
  });
});

describe('credentialProviders catalogue vs migration 017', () => {
  it('every seeded provider really is anthropic-protocol', () => {
    const anthropicUpstream = /(api\.anthropic\.com|\/api\/anthropic|\/api\/vertex-ai)$/;
    const wrong = Object.entries(credentialProviders)
      .filter(([, provider]) => !anthropicUpstream.test(provider.upstream))
      .map(([id]) => id);

    expect(
      wrong,
      'migration 017 hardcodes protocol_family="anthropic" for every credentialProviders entry. ' +
        'Seed non-anthropic outlets in their own migration (see 022/030/032/033) instead of adding them here.',
    ).toEqual([]);
  });
});
