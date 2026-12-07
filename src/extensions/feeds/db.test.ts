import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { openFeedDb, closeFeedDb, getFeedDb, resetFeedDbForTest, shutdownFeedDb, startFeedDb } from './db.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { feedsHost } from './host-context.js';

feedsHost.set({ install: hostInstall, settings: hostExtensionSettings });

let tmpDir: string;
let dbPath: string;

beforeEach(() => {
  resetFeedDbForTest();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-feed-db-'));
  dbPath = path.join(tmpDir, 'feed.db');
});

afterEach(() => {
  shutdownFeedDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('openFeedDb', () => {
  it('creates a fresh DB and applies all migrations', () => {
    const db = openFeedDb(dbPath);

    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{
      name: string;
    }>;
    const names = tables.map((t) => t.name);

    expect(names).toContain('feed_sources');
    expect(names).toContain('feed_state');
    expect(names).toContain('feed_items');
    expect(names).toContain('feed_scores');
    expect(names).toContain('feed_briefings');
    expect(names).toContain('email_items');
    expect(names).toContain('schema_version');

    const scoreColumns = db.prepare('PRAGMA table_info(feed_scores)').all() as Array<{ name: string }>;
    const briefingColumns = db.prepare('PRAGMA table_info(feed_briefings)').all() as Array<{ name: string }>;
    expect(scoreColumns.map((column) => column.name)).toContain('operation_id');
    expect(briefingColumns.map((column) => column.name)).toContain('operation_id');

    closeFeedDb(db);
  });

  it('is idempotent when opened more than once', () => {
    const first = openFeedDb(dbPath);
    const v1 = first.prepare('SELECT max(version) AS version FROM schema_version').get() as { version: number };
    closeFeedDb(first);

    const second = openFeedDb(dbPath);
    const v2 = second.prepare('SELECT max(version) AS version FROM schema_version').get() as { version: number };
    closeFeedDb(second);

    expect(v2.version).toBe(v1.version);
  });

  it('enforces source and item uniqueness plus status constraints', () => {
    const db = openFeedDb(dbPath);

    const source = db
      .prepare(
        `
        INSERT INTO feed_sources (kind, identifier, display_name, added_at)
        VALUES ('rss', 'https://example.test/feed.xml', 'Example', '2026-05-09T00:00:00.000Z')
      `,
      )
      .run();

    expect(() => {
      db.prepare(
        `
          INSERT INTO feed_sources (kind, identifier, added_at)
          VALUES ('rss', 'https://example.test/feed.xml', '2026-05-09T00:00:00.000Z')
        `,
      ).run();
    }).toThrow();

    db.prepare(
      `
        INSERT INTO feed_items (source_id, external_id, body, fetched_at, status)
        VALUES (?, 'item-1', 'body', '2026-05-09T00:00:00.000Z', 'pending')
      `,
    ).run(source.lastInsertRowid);

    expect(() => {
      db.prepare(
        `
          INSERT INTO feed_items (source_id, external_id, body, fetched_at, status)
          VALUES (?, 'item-1', 'body again', '2026-05-09T00:01:00.000Z', 'pending')
        `,
      ).run(source.lastInsertRowid);
    }).toThrow();

    expect(() => {
      db.prepare(
        `
          INSERT INTO feed_items (source_id, external_id, body, fetched_at, status)
          VALUES (?, 'item-2', 'body', '2026-05-09T00:02:00.000Z', 'unknown')
        `,
      ).run(source.lastInsertRowid);
    }).toThrow();

    closeFeedDb(db);
  });

  it('closes a newly-created handle when schema migration fails', () => {
    const malformed = new Database(dbPath);
    malformed.exec('CREATE TABLE schema_version (wrong_column TEXT)');
    malformed.close();
    const closeSpy = vi.spyOn(Database.prototype, 'close');
    try {
      expect(() => openFeedDb(dbPath)).toThrow();
      expect(closeSpy).toHaveBeenCalledOnce();
    } finally {
      closeSpy.mockRestore();
    }
  });

  it('starts one explicit singleton and forbids lazy reopen after shutdown', () => {
    const started = startFeedDb(dbPath);
    expect(getFeedDb()).toBe(started);
    expect(shutdownFeedDb()).toEqual({ closed: true });
    expect(started.open).toBe(false);
    expect(shutdownFeedDb()).toEqual({ closed: false });
    expect(() => getFeedDb()).toThrow('startup stopped');
    expect(() => startFeedDb(dbPath)).toThrow('startup stopped');
  });

  it('allows a new lifecycle only after the explicit test reset', () => {
    const first = startFeedDb(dbPath);
    expect(() => resetFeedDbForTest()).toThrow('shut it down first');
    shutdownFeedDb();
    resetFeedDbForTest();

    const second = startFeedDb(dbPath);
    expect(second).not.toBe(first);
    expect(second.open).toBe(true);
  });
});
