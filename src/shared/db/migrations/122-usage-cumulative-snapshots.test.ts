import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb, runMigrations } from '../index.js';
import { migration122AddUsageSnapshotColumns } from './122-usage-cumulative-snapshots.js';

beforeEach(() => {
  initTestDb();
  runMigrations(getDb());
});

afterEach(() => {
  closeDb();
});

describe('migration 122: usage-cumulative-snapshots', () => {
  it('adds the provider session and running-cost columns as nullable', () => {
    const cols = getDb().prepare("PRAGMA table_info('usage_turns')").all() as Array<{ name: string; notnull: number }>;
    const byName = new Map(cols.map((c) => [c.name, c]));
    expect(byName.get('provider_session_id')?.notnull).toBe(0);
    expect(byName.get('cumulative_cost_usd')?.notnull).toBe(0);
  });

  it('indexes the latest-snapshot lookup', () => {
    const columns = getDb().prepare("PRAGMA index_info('idx_usage_provider_session')").all() as Array<{ name: string }>;
    expect(columns.map((c) => c.name)).toEqual(['provider', 'provider_session_id', 'created_at']);
  });

  it('is safe to apply again', () => {
    expect(() => migration122AddUsageSnapshotColumns.up(getDb())).not.toThrow();
  });
});
