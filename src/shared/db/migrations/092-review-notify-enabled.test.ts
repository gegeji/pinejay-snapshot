import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb } from '../index.js';
import { migrations } from './index.js';
import { migration092AddReviewNotifySwitch } from './092-review-notify-enabled.js';

beforeEach(() => {
  initTestDb();
  for (const migration of migrations) if (migration.version < 119) migration.up(getDb());
});

afterEach(() => {
  closeDb();
});

describe('migration 092: review-notify-enabled', () => {
  it('adds agent_groups.review_notify_enabled defaulting to 1 (on)', () => {
    const cols = getDb().prepare('PRAGMA table_info(agent_groups)').all() as {
      name: string;
      notnull: number;
      dflt_value: string | null;
    }[];

    const col = cols.find((c) => c.name === 'review_notify_enabled');
    expect(col, 'review_notify_enabled should exist').toBeDefined();
    expect(col!.notnull).toBe(1);
    expect(String(col!.dflt_value)).toBe('1');
  });

  it('inserting a minimal agent_groups row defaults the notify flag to on (1)', () => {
    const db = getDb();
    db.prepare(
      `INSERT INTO agent_groups (id, name, folder, created_at)
       VALUES (?, ?, ?, ?)`,
    ).run('test-group', 'test-group', 'test-group', new Date().toISOString());

    const row = db.prepare('SELECT * FROM agent_groups WHERE id = ?').get('test-group') as Record<string, unknown>;
    expect(row.review_notify_enabled).toBe(1);
  });

  it('is idempotent — running the migration body twice does not throw', () => {
    migration092AddReviewNotifySwitch.up(getDb());
    migration092AddReviewNotifySwitch.up(getDb());
    const cols = getDb().prepare('PRAGMA table_info(agent_groups)').all() as Array<{ name: string }>;
    expect(cols.filter((c) => c.name === 'review_notify_enabled')).toHaveLength(1);
  });
});
