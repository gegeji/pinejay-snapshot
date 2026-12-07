import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb, runMigrations } from '../index.js';
import { migration091AddSessionReviewLastSeq } from './091-review-content-watermark.js';

beforeEach(() => {
  initTestDb();
  runMigrations(getDb());
});

afterEach(() => {
  closeDb();
});

describe('migration 091: review-content-watermark', () => {
  it('adds sessions.review_last_seq as a nullable INTEGER', () => {
    const cols = getDb().prepare('PRAGMA table_info(sessions)').all() as {
      name: string;
      notnull: number;
      type: string;
    }[];

    const col = cols.find((c) => c.name === 'review_last_seq');
    expect(col, 'review_last_seq should exist').toBeDefined();
    expect(col!.notnull).toBe(0);
    expect(col!.type.toUpperCase()).toBe('INTEGER');
  });

  it('inserting a minimal sessions row defaults review_last_seq to NULL', () => {
    const db = getDb();
    db.prepare(
      `INSERT INTO agent_groups (id, name, folder, created_at)
       VALUES (?, ?, ?, ?)`,
    ).run('test-group', 'test-group', 'test-group', new Date().toISOString());
    db.prepare(
      `INSERT INTO sessions (id, agent_group_id, status, container_status, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run('test-session', 'test-group', 'active', 'idle', new Date().toISOString());

    const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get('test-session') as Record<string, unknown>;
    expect(row.review_last_seq).toBeNull();
  });

  it('is idempotent — running the migration body twice does not throw', () => {
    migration091AddSessionReviewLastSeq.up(getDb());
    migration091AddSessionReviewLastSeq.up(getDb());
    const cols = getDb().prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
    expect(cols.filter((c) => c.name === 'review_last_seq')).toHaveLength(1);
  });
});
