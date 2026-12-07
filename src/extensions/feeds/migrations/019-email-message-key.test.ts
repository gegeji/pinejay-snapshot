import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyMigrations } from './index.js';

let tmpDir: string;
let db: Database.Database;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-feed-migration-019-'));
  db = new Database(path.join(tmpDir, 'feed.db'));
});

afterEach(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('feed migration 019', () => {
  it('drops pending copies of messages another account already stored and moves their star to the kept copy', () => {
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);`);
    applyMigrationsUpTo(db, 18);
    db.exec(`
      INSERT INTO email_items(account,account_label,message_id,from_email,subject,body,received_at,fetched_at,starred,importance,disposition)
        VALUES
          ('gmail','Gmail','<pair@mail.example>','a@example.test','Pair','Body','2026-10-01T00:00:00Z','2026-10-03T00:00:00Z',0,'normal',NULL),
          ('qq','QQ','<PAIR@mail.example>','a@example.test','Pair','Body','2026-10-01T00:00:00Z','2026-10-03T00:00:00Z',1,'high',NULL),
          ('gmail','Gmail','<done@mail.example>','b@example.test','Done','Body','2026-10-01T00:00:00Z','2026-10-03T00:00:00Z',0,NULL,'summarized'),
          ('qq','QQ','<done@mail.example>','b@example.test','Done','Body','2026-10-01T00:00:00Z','2026-10-03T00:00:00Z',0,NULL,NULL),
          ('qq','QQ','<summarized-copy@mail.example>','c@example.test','Both','Body','2026-10-01T00:00:00Z','2026-10-03T00:00:00Z',0,NULL,'summarized'),
          ('gmail','Gmail','<summarized-copy@mail.example>','c@example.test','Both','Body','2026-10-01T00:00:00Z','2026-10-03T00:00:00Z',0,NULL,'summarized'),
          ('gmail','Gmail','fallback-1','d@example.test','Fallback','Body','2026-10-01T00:00:00Z','2026-10-03T00:00:00Z',0,NULL,NULL),
          ('qq','QQ','fallback-1','d@example.test','Fallback','Body','2026-10-01T00:00:00Z','2026-10-03T00:00:00Z',0,NULL,NULL);
    `);

    applyMigrations(db);

    expect(
      db
        .prepare(
          'SELECT id, starred, importance, disposition, disposition_reason, disposition_actor FROM email_items ORDER BY id',
        )
        .all(),
    ).toEqual([
      { id: 1, starred: 1, importance: 'high', disposition: null, disposition_reason: null, disposition_actor: null },
      {
        id: 2,
        starred: 1,
        importance: 'high',
        disposition: 'suppressed',
        disposition_reason: 'duplicate_message_id: kept email 1',
        disposition_actor: 'host:email-fetch',
      },
      {
        id: 3,
        starred: 0,
        importance: null,
        disposition: 'summarized',
        disposition_reason: null,
        disposition_actor: null,
      },
      {
        id: 4,
        starred: 0,
        importance: null,
        disposition: 'suppressed',
        disposition_reason: 'duplicate_message_id: kept email 3',
        disposition_actor: 'host:email-fetch',
      },
      {
        id: 5,
        starred: 0,
        importance: null,
        disposition: 'summarized',
        disposition_reason: null,
        disposition_actor: null,
      },
      {
        id: 6,
        starred: 0,
        importance: null,
        disposition: 'summarized',
        disposition_reason: null,
        disposition_actor: null,
      },
      { id: 7, starred: 0, importance: null, disposition: null, disposition_reason: null, disposition_actor: null },
      { id: 8, starred: 0, importance: null, disposition: null, disposition_reason: null, disposition_actor: null },
    ]);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_email_items_message_key'").get(),
    ).toEqual({ name: 'idx_email_items_message_key' });
  });
});

function applyMigrationsUpTo(target: Database.Database, lastVersion: number): void {
  const later = Array.from({ length: 100 }, (_, index) => lastVersion + 1 + index);
  const mark = target.prepare("INSERT INTO schema_version VALUES (?, 'pending', 'x')");
  for (const version of later) mark.run(version);
  applyMigrations(target);
  target.prepare('DELETE FROM schema_version WHERE version > ?').run(lastVersion);
}
