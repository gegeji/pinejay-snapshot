import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration037CreateInboundJournal } from './037-inbound-journal.js';

describe('migration 037: inbound-journal', () => {
  it('creates inbound_journal idempotently with the expected columns and index', () => {
    const db = new Database(':memory:');
    migration037CreateInboundJournal.up(db);
    migration037CreateInboundJournal.up(db); // idempotent

    const cols = (db.prepare("PRAGMA table_info('inbound_journal')").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    expect(cols).toEqual(
      expect.arrayContaining([
        'idem_key',
        'channel_type',
        'platform_id',
        'thread_id',
        'platform_message_id',
        'payload',
        'status',
        'owner',
        'attempts',
        'last_error',
        'received_at',
        'committed_at',
      ]),
    );

    const idx = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='inbound_journal'")
      .all() as Array<{ name: string }>;
    expect(idx.some((i) => i.name === 'idx_inbound_journal_pending')).toBe(true);
  });

  it('enforces the status CHECK constraint', () => {
    const db = new Database(':memory:');
    migration037CreateInboundJournal.up(db);
    expect(() =>
      db
        .prepare(
          `INSERT INTO inbound_journal (idem_key, channel_type, platform_id, platform_message_id, payload, status, received_at)
           VALUES ('k','telegram','p','m','{}','bogus','2026-06-04T00:00:00Z')`,
        )
        .run(),
    ).toThrow();
  });
});
