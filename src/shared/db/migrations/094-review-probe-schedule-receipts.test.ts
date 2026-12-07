import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb, runMigrations } from '../index.js';
import { migration094CreateReviewProbeScheduleReceipts } from './094-review-probe-schedule-receipts.js';

beforeEach(() => {
  initTestDb();
  runMigrations(getDb());
});

afterEach(() => {
  closeDb();
});

describe('migration 094: review-probe-schedule-receipts', () => {
  it('creates the review_probe_schedule_receipts table', () => {
    const cols = getDb().prepare('PRAGMA table_info(review_probe_schedule_receipts)').all() as {
      name: string;
      notnull: number;
      pk: number;
    }[];
    expect(cols.map((c) => c.name).sort()).toEqual(['message_out_id', 'scheduled_at', 'session_id']);
    expect(cols.find((c) => c.name === 'message_out_id')?.pk).toBe(1);
  });

  it('the first claim for a message_out_id inserts and reports one changed row', () => {
    const info = getDb()
      .prepare(
        'INSERT OR IGNORE INTO review_probe_schedule_receipts (message_out_id, session_id, scheduled_at) VALUES (?, ?, ?)',
      )
      .run('rr-1', 'sess-1', new Date().toISOString());
    expect(info.changes).toBe(1);
  });

  it('a second claim for the same message_out_id is a no-op (changes = 0)', () => {
    const db = getDb();
    const now = new Date().toISOString();
    db.prepare(
      'INSERT OR IGNORE INTO review_probe_schedule_receipts (message_out_id, session_id, scheduled_at) VALUES (?, ?, ?)',
    ).run('rr-dup', 'sess-1', now);
    const second = db
      .prepare(
        'INSERT OR IGNORE INTO review_probe_schedule_receipts (message_out_id, session_id, scheduled_at) VALUES (?, ?, ?)',
      )
      .run('rr-dup', 'sess-1', now);
    expect(second.changes).toBe(0);
    const rows = db.prepare('SELECT * FROM review_probe_schedule_receipts WHERE message_out_id = ?').all('rr-dup');
    expect(rows).toHaveLength(1);
  });

  it('is idempotent — running the migration body twice does not throw', () => {
    migration094CreateReviewProbeScheduleReceipts.up(getDb());
    migration094CreateReviewProbeScheduleReceipts.up(getDb());
    const cols = getDb().prepare('PRAGMA table_info(review_probe_schedule_receipts)').all() as Array<{
      name: string;
    }>;
    expect(cols.filter((c) => c.name === 'message_out_id')).toHaveLength(1);
  });
});
