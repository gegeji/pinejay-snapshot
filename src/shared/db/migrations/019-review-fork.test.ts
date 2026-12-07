import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb, runMigrations } from '../index.js';
import { migrations } from './index.js';
import { migration019AddReviewForkSettings } from './019-review-fork.js';

beforeEach(() => {
  initTestDb();
  for (const migration of migrations) if (migration.version < 119) migration.up(getDb());
});

afterEach(() => {
  closeDb();
});

describe('migration 019: review-fork', () => {
  it('adds sessions.review_triggered_at column', () => {
    const cols = getDb().prepare('PRAGMA table_info(sessions)').all() as { name: string }[];
    expect(cols.find((c) => c.name === 'review_triggered_at')).toBeDefined();
  });

  it('adds agent_groups review_fork_* and review_snapshot_retention_days columns with correct defaults', () => {
    const cols = getDb().prepare('PRAGMA table_info(agent_groups)').all() as {
      name: string;
      dflt_value: string | null;
    }[];

    const defaults: Record<string, string> = {
      review_fork_enabled: '1',
      review_fork_idle_seconds: '300',
      review_fork_timeout_seconds: '90',
      review_fork_max_iterations: '16',
      review_fork_max_patch_lines: '200',
      review_fork_max_tokens: '50000',
      review_snapshot_retention_days: '30',
    };

    for (const [colName, expectedDefault] of Object.entries(defaults)) {
      const col = cols.find((c) => c.name === colName);
      expect(col, `column ${colName} should exist`).toBeDefined();
      expect(String(col!.dflt_value), `${colName} default`).toBe(expectedDefault);
    }
  });

  it('running runMigrations() twice does not throw or re-touch schema_version (name-gate behavior, not migration019AddReviewForkSettings itself)', () => {
    closeDb();
    initTestDb();
    runMigrations(getDb());
    runMigrations(getDb());
    const rows = getDb().prepare("SELECT COUNT(*) AS n FROM schema_version WHERE name = 'review-fork'").get() as {
      n: number;
    };
    expect(rows.n).toBe(1);
  });

  it('running the raw up() body twice throws — idempotency here is provided by the runner name gate, not by migration019AddReviewForkSettings itself', () => {
    expect(() => migration019AddReviewForkSettings.up(getDb())).toThrow(/duplicate column/i);
  });
});
