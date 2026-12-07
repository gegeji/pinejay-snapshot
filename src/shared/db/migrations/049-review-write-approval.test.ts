import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb } from '../index.js';
import { migrations } from './index.js';
import { migration049AddReviewWriteApprovalSwitch } from './049-review-write-approval.js';

beforeEach(() => {
  initTestDb();
  for (const migration of migrations) if (migration.version < 119) migration.up(getDb());
});

afterEach(() => {
  closeDb();
});

describe('migration 049: review-write-approval', () => {
  it('adds agent_groups.review_write_approval_enabled defaulting to 0 (off)', () => {
    const cols = getDb().prepare('PRAGMA table_info(agent_groups)').all() as {
      name: string;
      notnull: number;
      dflt_value: string | null;
    }[];

    const col = cols.find((c) => c.name === 'review_write_approval_enabled');
    expect(col, 'review_write_approval_enabled should exist').toBeDefined();
    expect(col!.notnull).toBe(1);
    expect(String(col!.dflt_value)).toBe('0');
  });

  it('inserting a minimal agent_groups row defaults the gate to off (0)', () => {
    const db = getDb();
    db.prepare(
      `INSERT INTO agent_groups (id, name, folder, created_at)
       VALUES (?, ?, ?, ?)`,
    ).run('test-group', 'test-group', 'test-group', new Date().toISOString());

    const row = db.prepare('SELECT * FROM agent_groups WHERE id = ?').get('test-group') as Record<string, unknown>;
    expect(row.review_write_approval_enabled).toBe(0);
  });

  it('is idempotent — running the migration body twice does not throw', () => {
    migration049AddReviewWriteApprovalSwitch.up(getDb());
    migration049AddReviewWriteApprovalSwitch.up(getDb());
    const cols = getDb().prepare('PRAGMA table_info(agent_groups)').all() as Array<{ name: string }>;
    expect(cols.filter((c) => c.name === 'review_write_approval_enabled')).toHaveLength(1);
  });
});
