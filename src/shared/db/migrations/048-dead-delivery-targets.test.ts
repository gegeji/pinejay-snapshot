import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { closeDb, getDb, initTestDb, runMigrations } from '../index.js';
import { migration048CreateDeadDeliveryTargets } from './048-dead-delivery-targets.js';

beforeEach(() => {
  initTestDb();
  runMigrations(getDb());
});

afterEach(() => {
  closeDb();
});

describe('migration 048: dead-delivery-targets', () => {
  it('creates the dead_delivery_targets table with expected columns', () => {
    const cols = getDb().prepare("PRAGMA table_info('dead_delivery_targets')").all() as Array<{ name: string }>;
    const names = cols.map((c) => c.name).sort();
    expect(names).toEqual(['channel_type', 'marked_at', 'platform_id', 'reason'].sort());
  });

  it('starts empty', () => {
    const count = (getDb().prepare('SELECT COUNT(*) AS n FROM dead_delivery_targets').get() as { n: number }).n;
    expect(count).toBe(0);
  });

  it('enforces PRIMARY KEY(channel_type, platform_id) — duplicate insert throws', () => {
    const db = getDb();
    const ts = new Date().toISOString();
    db.prepare(
      `INSERT INTO dead_delivery_targets (channel_type, platform_id, reason, marked_at) VALUES (?, ?, ?, ?)`,
    ).run('telegram', 'chat-1', 'forbidden', ts);
    expect(() =>
      db
        .prepare(`INSERT INTO dead_delivery_targets (channel_type, platform_id, reason, marked_at) VALUES (?, ?, ?, ?)`)
        .run('telegram', 'chat-1', 'forbidden-again', ts),
    ).toThrow();
  });

  it('is idempotent — running the migration body twice does not throw or duplicate rows', () => {
    migration048CreateDeadDeliveryTargets.up(getDb());
    migration048CreateDeadDeliveryTargets.up(getDb());
    const count = (getDb().prepare('SELECT COUNT(*) AS n FROM dead_delivery_targets').get() as { n: number }).n;
    expect(count).toBe(0);
  });
});
