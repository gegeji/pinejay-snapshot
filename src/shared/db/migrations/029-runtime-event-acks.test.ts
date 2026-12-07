import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { up, down } from './029-runtime-event-acks.js';

describe('migration 029: runtime_event_acks', () => {
  it('creates the table with expected columns', () => {
    const db = new Database(':memory:');
    up(db);
    const cols = db.prepare("PRAGMA table_info('runtime_event_acks')").all() as Array<{ name: string; type: string }>;
    expect(cols.map((c) => c.name).sort()).toEqual(['dedupe_key', 'emitted_at', 'expires_at']);
  });

  it('creates the expires_at index', () => {
    const db = new Database(':memory:');
    up(db);
    const idx = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='runtime_event_acks'")
      .all() as Array<{ name: string }>;
    expect(idx.map((i) => i.name)).toContain('idx_acks_expires');
  });

  it('is reversible (down drops the table)', () => {
    const db = new Database(':memory:');
    up(db);
    down(db);
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='runtime_event_acks'").all();
    expect(rows).toEqual([]);
  });

  it('enforces dedupe_key uniqueness', () => {
    const db = new Database(':memory:');
    up(db);
    db.prepare(
      "INSERT INTO runtime_event_acks (dedupe_key, emitted_at, expires_at) VALUES ('k', '2026-05-17T00:00:00Z', '2026-05-18T00:00:00Z')",
    ).run();
    expect(() =>
      db
        .prepare(
          "INSERT INTO runtime_event_acks (dedupe_key, emitted_at, expires_at) VALUES ('k', '2026-05-17T01:00:00Z', '2026-05-18T01:00:00Z')",
        )
        .run(),
    ).toThrow(/UNIQUE constraint failed/);
  });
});
