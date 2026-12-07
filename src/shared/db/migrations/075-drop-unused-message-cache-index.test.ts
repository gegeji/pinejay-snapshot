import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration074RebuildActiveSessionIndexAndIndexMessageCache } from './074-session-index-and-message-cache-index.js';
import { migration075DropMessageCacheTimestampIndex } from './075-drop-unused-message-cache-index.js';

function seedSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE sessions (
      id                  TEXT PRIMARY KEY,
      agent_group_id      TEXT NOT NULL,
      messaging_group_id  TEXT,
      thread_id           TEXT,
      logical_channel_id  TEXT,
      status              TEXT NOT NULL
    );
    CREATE TABLE message_cache (
      channel_type        TEXT NOT NULL,
      platform_id         TEXT NOT NULL,
      thread_id           TEXT,
      platform_message_id TEXT NOT NULL,
      sender              TEXT,
      text                TEXT,
      direction           TEXT NOT NULL CHECK(direction IN ('inbound', 'outbound')),
      timestamp           TEXT NOT NULL,
      PRIMARY KEY(channel_type, platform_id, thread_id, platform_message_id)
    );
  `);
}

function indexNames(db: Database.Database): string[] {
  return (db.prepare(`PRAGMA index_list('message_cache')`).all() as Array<{ name: string }>).map((i) => i.name);
}

describe('migration075DropMessageCacheTimestampIndex drop unused message_cache index', () => {
  it('removes the index migration 074 created', () => {
    const db = new Database(':memory:');
    seedSchema(db);
    migration074RebuildActiveSessionIndexAndIndexMessageCache.up(db);
    expect(indexNames(db)).toContain('idx_message_cache_timestamp');

    migration075DropMessageCacheTimestampIndex.up(db);
    expect(indexNames(db)).not.toContain('idx_message_cache_timestamp');
  });

  it('leaves the reads that matter working — they were never served by it', () => {
    const db = new Database(':memory:');
    seedSchema(db);
    migration074RebuildActiveSessionIndexAndIndexMessageCache.up(db);
    migration075DropMessageCacheTimestampIndex.up(db);
    db.prepare(
      `INSERT INTO message_cache
         (channel_type, platform_id, thread_id, platform_message_id, sender, text, direction, timestamp)
       VALUES ('telegram', 'p', NULL, 'm', 's', 't', 'inbound', '2026-07-26T00:00:00Z')`,
    ).run();

    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT timestamp FROM message_cache
          WHERE channel_type = 'telegram' AND platform_id = 'p'
            AND ((thread_id IS NULL AND NULL IS NULL) OR thread_id = NULL)
            AND platform_message_id = 'm'`,
      )
      .all() as Array<{ detail: string }>;
    expect(plan.map((row) => row.detail).join(' | ')).toMatch(/sqlite_autoindex_message_cache_1/);

    const row = db
      .prepare(
        `SELECT text FROM message_cache
          WHERE channel_type = ? AND platform_id = ? AND thread_id IS ? AND platform_message_id = ?`,
      )
      .get('telegram', 'p', null, 'm');
    expect(row).toEqual({ text: 't' });
  });

  it('is idempotent on a schema that never had the index', () => {
    const db = new Database(':memory:');
    seedSchema(db);
    expect(() => migration075DropMessageCacheTimestampIndex.up(db)).not.toThrow();
    expect(() => migration075DropMessageCacheTimestampIndex.up(db)).not.toThrow();
  });
});
