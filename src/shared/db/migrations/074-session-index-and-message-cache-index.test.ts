import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration025AddUniqueActiveSessionIndex } from './025-sessions-unique-active.js';
import { migration074RebuildActiveSessionIndexAndIndexMessageCache } from './074-session-index-and-message-cache-index.js';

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

const insertSession = `
  INSERT INTO sessions (id, agent_group_id, messaging_group_id, thread_id, logical_channel_id, status)
  VALUES (?, ?, ?, ?, ?, 'active')
`;

describe('migration074RebuildActiveSessionIndexAndIndexMessageCache session + message_cache indexes', () => {
  it('lets two active logical-channel sessions share the messaging-group tuple', () => {
    const db = new Database(':memory:');
    seedSchema(db);
    migration025AddUniqueActiveSessionIndex.up(db);

    db.prepare(insertSession).run('s1', 'g', 'mg', 't', 'lc-a');
    expect(() => db.prepare(insertSession).run('s2', 'g', 'mg', 't', 'lc-b')).toThrow(/UNIQUE/);

    migration074RebuildActiveSessionIndexAndIndexMessageCache.up(db);

    db.prepare(insertSession).run('s2', 'g', 'mg', 't', 'lc-b');
    expect(db.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({ n: 2 });
  });

  it('still rejects a second active non-logical-channel session for one tuple', () => {
    const db = new Database(':memory:');
    seedSchema(db);
    migration025AddUniqueActiveSessionIndex.up(db);
    migration074RebuildActiveSessionIndexAndIndexMessageCache.up(db);

    db.prepare(insertSession).run('s1', 'g', 'mg', 't', null);
    expect(() => db.prepare(insertSession).run('s2', 'g', 'mg', 't', null)).toThrow(/UNIQUE/);
  });

  it('creates idx_message_cache_timestamp, which the real lookups do not need', () => {
    const db = new Database(':memory:');
    seedSchema(db);
    migration074RebuildActiveSessionIndexAndIndexMessageCache.up(db);

    const indexes = db.prepare(`PRAGMA index_list('message_cache')`).all() as Array<{ name: string }>;
    expect(indexes.map((i) => i.name)).toContain('idx_message_cache_timestamp');

    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT timestamp FROM message_cache
          WHERE channel_type = 'telegram' AND platform_id = 'p'
            AND ((thread_id IS NULL AND NULL IS NULL) OR thread_id = NULL)
            AND platform_message_id = 'm'`,
      )
      .all() as Array<{ detail: string }>;
    const detail = plan.map((row) => row.detail).join(' | ');
    expect(detail).not.toContain('idx_message_cache_timestamp');
  });

  it('is idempotent on its own — the runner is not the only guard', () => {
    const db = new Database(':memory:');
    seedSchema(db);
    migration074RebuildActiveSessionIndexAndIndexMessageCache.up(db);
    expect(() => migration074RebuildActiveSessionIndexAndIndexMessageCache.up(db)).not.toThrow();
  });
});
