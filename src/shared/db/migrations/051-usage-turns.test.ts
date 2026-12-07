import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { closeDb, getDb, initTestDb, runMigrations } from '../index.js';
import { migration051CreateUsageTurns } from './051-usage-turns.js';

beforeEach(() => {
  initTestDb();
  runMigrations(getDb());
});

afterEach(() => {
  closeDb();
});

describe('migration 051: usage-turns', () => {
  it('creates the usage_turns table with the expected columns', () => {
    const cols = getDb().prepare("PRAGMA table_info('usage_turns')").all() as Array<{ name: string }>;
    const names = cols.map((c) => c.name).sort();
    expect(names).toEqual(
      [
        'id',
        'usage_uuid',
        'created_at',
        'agent_group_id',
        'session_id',
        'turn_id',
        'kind',
        'channel',
        'provider',
        'model_id',
        'tokens_in',
        'tokens_out',
        'cache_read_tokens',
        'cache_write_tokens',
        'cost_usd',
        'cost_estimated',
        'usage_json',
        'provider_session_id',
        'cumulative_cost_usd',
      ].sort(),
    );
  });

  it('creates the two aggregation indexes', () => {
    const idx = getDb().prepare("PRAGMA index_list('usage_turns')").all() as Array<{ name: string }>;
    const names = idx.map((i) => i.name);
    expect(names).toContain('idx_usage_group_time');
    expect(names).toContain('idx_usage_time');
  });

  it('starts empty', () => {
    const count = (getDb().prepare('SELECT COUNT(*) AS n FROM usage_turns').get() as { n: number }).n;
    expect(count).toBe(0);
  });

  it('enforces UNIQUE(usage_uuid) — duplicate insert throws', () => {
    const db = getDb();
    const insert = db.prepare(
      `INSERT INTO usage_turns (usage_uuid, created_at, agent_group_id, session_id) VALUES (?, ?, ?, ?)`,
    );
    insert.run('u-1', '2026-07-02T00:00:00.000Z', 'feed_intel', 'sess-1');
    expect(() => insert.run('u-1', '2026-07-02T00:01:00.000Z', 'feed_intel', 'sess-1')).toThrow();
  });

  it('defaults cost_estimated to 0', () => {
    const db = getDb();
    db.prepare(`INSERT INTO usage_turns (usage_uuid, created_at, agent_group_id, session_id) VALUES (?, ?, ?, ?)`).run(
      'u-2',
      '2026-07-02T00:00:00.000Z',
      'feed_intel',
      'sess-1',
    );
    const row = db.prepare('SELECT cost_estimated FROM usage_turns WHERE usage_uuid = ?').get('u-2') as {
      cost_estimated: number;
    };
    expect(row.cost_estimated).toBe(0);
  });

  it('is idempotent — running the migration body twice does not throw or duplicate rows', () => {
    migration051CreateUsageTurns.up(getDb());
    migration051CreateUsageTurns.up(getDb());
    const count = (getDb().prepare('SELECT COUNT(*) AS n FROM usage_turns').get() as { n: number }).n;
    expect(count).toBe(0);
  });
});
