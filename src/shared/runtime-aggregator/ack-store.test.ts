import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { up } from '../db/migrations/029-runtime-event-acks.js';
import { makeAckStore } from '../db/ack-store.js';

describe('ack-store', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    up(db);
  });

  it('shouldEmit returns true for unseen key', () => {
    const store = makeAckStore(db);
    expect(store.shouldEmit('k1', new Date('2026-05-17T00:00:00Z'))).toBe(true);
  });

  it('shouldEmit returns false within window after markEmitted', () => {
    const store = makeAckStore(db);
    const t0 = new Date('2026-05-17T00:00:00Z');
    store.markEmitted('k1', t0, 24 * 3600 * 1000);
    const t1 = new Date('2026-05-17T12:00:00Z');
    expect(store.shouldEmit('k1', t1)).toBe(false);
  });

  it('shouldEmit returns true again after window expires', () => {
    const store = makeAckStore(db);
    const t0 = new Date('2026-05-17T00:00:00Z');
    store.markEmitted('k1', t0, 24 * 3600 * 1000);
    const t1 = new Date('2026-05-18T01:00:00Z');
    expect(store.shouldEmit('k1', t1)).toBe(true);
  });

  it('markEmitted on existing key updates emitted_at + expires_at (upsert)', () => {
    const store = makeAckStore(db);
    store.markEmitted('k1', new Date('2026-05-17T00:00:00Z'), 24 * 3600 * 1000);
    store.markEmitted('k1', new Date('2026-05-17T12:00:00Z'), 48 * 3600 * 1000);
    const row = db.prepare('SELECT emitted_at, expires_at FROM runtime_event_acks WHERE dedupe_key = ?').get('k1') as {
      emitted_at: string;
      expires_at: string;
    };
    expect(row.emitted_at).toBe('2026-05-17T12:00:00.000Z');
    expect(row.expires_at).toBe('2026-05-19T12:00:00.000Z');
  });

  it('pruneExpired removes rows whose expires_at < now', () => {
    const store = makeAckStore(db);
    store.markEmitted('old', new Date('2026-05-01T00:00:00Z'), 24 * 3600 * 1000);
    store.markEmitted('new', new Date('2026-05-17T00:00:00Z'), 24 * 3600 * 1000);
    const removed = store.pruneExpired(new Date('2026-05-17T12:00:00Z'));
    expect(removed).toBe(1);
    const remaining = db.prepare('SELECT dedupe_key FROM runtime_event_acks').all() as Array<{ dedupe_key: string }>;
    expect(remaining.map((r) => r.dedupe_key)).toEqual(['new']);
  });
});
