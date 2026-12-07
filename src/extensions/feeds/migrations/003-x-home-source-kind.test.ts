import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyMigrations } from './index.js';
import { migration001CreateFeedSchema } from './001-initial.js';
import { migration002AddDeliveryOperationIds } from './002-operation-ids.js';
import { migration003AllowXHomeSourceKind } from './003-x-home-source-kind.js';

let tmpDir: string;
let db: Database.Database;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-feed-migration-003-'));
  db = new Database(path.join(tmpDir, 'feed.db'));
  db.pragma('foreign_keys = ON');
});

afterEach(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('feed migration 003', () => {
  it('preserves existing sources and permits x_home inserts', () => {
    migration001CreateFeedSchema.up(db);
    migration002AddDeliveryOperationIds.up(db);
    db.prepare(
      `INSERT INTO feed_sources (kind, identifier, display_name, added_at)
       VALUES ('x_user', '@karpathy', 'Andrej Karpathy', '2026-05-09T00:00:00.000Z')`,
    ).run();

    migration003AllowXHomeSourceKind.up(db);

    db.prepare(
      `INSERT INTO feed_sources (kind, identifier, display_name, added_at)
       VALUES ('x_home', 'home', 'X Home Timeline', '2026-05-09T00:00:00.000Z')`,
    ).run();
    const rows = db.prepare('SELECT kind, identifier, display_name FROM feed_sources ORDER BY id ASC').all();

    expect(rows).toEqual([
      { kind: 'x_user', identifier: '@karpathy', display_name: 'Andrej Karpathy' },
      { kind: 'x_home', identifier: 'home', display_name: 'X Home Timeline' },
    ]);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('preserves child feed rows when applied through the registered migration runner', () => {
    migration001CreateFeedSchema.up(db);
    migration002AddDeliveryOperationIds.up(db);
    db.exec(`
      CREATE TABLE schema_version (
        version    INTEGER PRIMARY KEY,
        name       TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
      INSERT INTO schema_version (version, name, applied_at)
      VALUES
        (1, 'initial-feed-schema', '2026-05-09T00:00:00.000Z'),
        (2, 'delivery-operation-ids', '2026-05-09T00:00:00.000Z');
    `);
    const sourceId = Number(
      db
        .prepare(
          `INSERT INTO feed_sources (kind, identifier, display_name, added_at)
           VALUES ('x_user', '@karpathy', 'Andrej Karpathy', '2026-05-09T00:00:00.000Z')`,
        )
        .run().lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO feed_state (source_id, last_fetch_status)
       VALUES (?, 'ok')`,
    ).run(sourceId);
    db.prepare(
      `INSERT INTO feed_items (source_id, external_id, body, fetched_at, status)
       VALUES (?, 'tweet-1', 'Existing item', '2026-05-09T00:01:00.000Z', 'pending')`,
    ).run(sourceId);

    applyMigrations(db);

    db.prepare(
      `INSERT INTO feed_sources (kind, identifier, display_name, added_at)
       VALUES ('x_home', 'home', 'X Home Timeline', '2026-05-09T00:02:00.000Z')`,
    ).run();

    expect(db.prepare('SELECT COUNT(*) AS count FROM feed_state').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM feed_items').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT source_id, last_fetch_status FROM feed_state').get()).toEqual({
      source_id: sourceId,
      last_fetch_status: 'ok',
    });
    expect(db.prepare('SELECT source_id, external_id, body FROM feed_items').get()).toEqual({
      source_id: sourceId,
      external_id: 'tweet-1',
      body: 'Existing item',
    });
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('rolls back and restores foreign key enforcement when the rebuild cannot start', () => {
    migration001CreateFeedSchema.up(db);
    migration002AddDeliveryOperationIds.up(db);
    db.prepare(
      `INSERT INTO feed_sources (kind, identifier, display_name, added_at)
       VALUES ('x_user', '@karpathy', 'Andrej Karpathy', '2026-05-09T00:00:00.000Z')`,
    ).run();
    db.exec(`
      CREATE TABLE feed_sources_new (
        id INTEGER PRIMARY KEY
      );
    `);

    expect(() => migration003AllowXHomeSourceKind.up(db)).toThrow(/feed_sources_new/);

    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.prepare('SELECT kind, identifier FROM feed_sources').all()).toEqual([
      { kind: 'x_user', identifier: '@karpathy' },
    ]);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'feed_sources_new'").get(),
    ).toEqual({
      name: 'feed_sources_new',
    });
  });
});
