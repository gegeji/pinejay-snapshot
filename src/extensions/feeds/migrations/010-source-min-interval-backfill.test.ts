import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration001CreateFeedSchema } from './001-initial.js';
import { migration009AddSourceMinInterval } from './009-source-min-interval.js';
import { migration010BackfillSourceMinInterval } from './010-source-min-interval-backfill.js';

function seedAllPriorMigrations(db: Database.Database): void {
  migration001CreateFeedSchema.up(db);
  migration009AddSourceMinInterval.up(db);
}

describe('migration 010-source-min-interval-backfill', () => {
  it('backfills NULL podcast to 3600', () => {
    const db = new Database(':memory:');
    seedAllPriorMigrations(db);
    db.prepare(
      `INSERT INTO feed_sources (kind, identifier, added_at)
       VALUES ('podcast', 'https://www.youtube.com/feeds/videos.xml?channel_id=X', '2026-05-01T00:00:00Z')`,
    ).run();

    migration010BackfillSourceMinInterval.up(db);

    const row = db
      .prepare(`SELECT min_interval_seconds FROM feed_sources WHERE identifier = ?`)
      .get('https://www.youtube.com/feeds/videos.xml?channel_id=X') as { min_interval_seconds: number };
    expect(row.min_interval_seconds).toBe(3600);
  });

  it('backfills NULL x_user and x_home to 1800', () => {
    const db = new Database(':memory:');
    seedAllPriorMigrations(db);
    db.prepare(
      `INSERT INTO feed_sources (kind, identifier, added_at) VALUES ('x_user', 'alice', '2026-05-01T00:00:00Z')`,
    ).run();
    db.prepare(
      `INSERT INTO feed_sources (kind, identifier, added_at) VALUES ('x_home', 'home', '2026-05-01T00:00:00Z')`,
    ).run();

    migration010BackfillSourceMinInterval.up(db);

    const xu = db.prepare(`SELECT min_interval_seconds FROM feed_sources WHERE kind = 'x_user'`).get() as {
      min_interval_seconds: number;
    };
    const xh = db.prepare(`SELECT min_interval_seconds FROM feed_sources WHERE kind = 'x_home'`).get() as {
      min_interval_seconds: number;
    };
    expect(xu.min_interval_seconds).toBe(1800);
    expect(xh.min_interval_seconds).toBe(1800);
  });

  it('backfills NULL rss to 1800 (matching stated fe962d23 default)', () => {
    const db = new Database(':memory:');
    seedAllPriorMigrations(db);
    db.prepare(
      `INSERT INTO feed_sources (kind, identifier, added_at)
       VALUES ('rss', 'https://example.test/feed.xml', '2026-05-01T00:00:00Z')`,
    ).run();

    migration010BackfillSourceMinInterval.up(db);

    const row = db
      .prepare(`SELECT min_interval_seconds FROM feed_sources WHERE identifier = ?`)
      .get('https://example.test/feed.xml') as { min_interval_seconds: number };
    expect(row.min_interval_seconds).toBe(1800);
  });

  it('leaves operator-set non-NULL values unchanged (jintiankansha 1200)', () => {
    const db = new Database(':memory:');
    seedAllPriorMigrations(db);
    db.prepare(
      `INSERT INTO feed_sources (kind, identifier, added_at, min_interval_seconds)
       VALUES ('rss', 'https://r.jintiankansha.me/example', '2026-05-01T00:00:00Z', 1200)`,
    ).run();

    migration010BackfillSourceMinInterval.up(db);

    const row = db
      .prepare(`SELECT min_interval_seconds FROM feed_sources WHERE identifier = ?`)
      .get('https://r.jintiankansha.me/example') as { min_interval_seconds: number };
    expect(row.min_interval_seconds).toBe(1200);
  });

  it('is idempotent — second run does not touch already-non-NULL rows', () => {
    const db = new Database(':memory:');
    seedAllPriorMigrations(db);
    db.prepare(
      `INSERT INTO feed_sources (kind, identifier, added_at) VALUES ('podcast', 'pod-1', '2026-05-01T00:00:00Z')`,
    ).run();

    migration010BackfillSourceMinInterval.up(db);
    const firstRead = db.prepare(`SELECT min_interval_seconds FROM feed_sources WHERE identifier = ?`).get('pod-1') as {
      min_interval_seconds: number;
    };
    expect(firstRead.min_interval_seconds).toBe(3600);

    db.prepare(`UPDATE feed_sources SET min_interval_seconds = 9999 WHERE identifier = ?`).run('pod-1');

    expect(() => migration010BackfillSourceMinInterval.up(db)).not.toThrow();
    const secondRead = db
      .prepare(`SELECT min_interval_seconds FROM feed_sources WHERE identifier = ?`)
      .get('pod-1') as { min_interval_seconds: number };
    expect(secondRead.min_interval_seconds).toBe(9999);
  });

  it('is safe on schema-less DBs (no feed_sources table)', () => {
    const db = new Database(':memory:');
    expect(() => migration010BackfillSourceMinInterval.up(db)).not.toThrow();
  });

  it('is safe on DBs that ran 001 but not 009 (no min_interval_seconds column)', () => {
    const db = new Database(':memory:');
    migration001CreateFeedSchema.up(db);
    expect(() => migration010BackfillSourceMinInterval.up(db)).not.toThrow();
  });
});
