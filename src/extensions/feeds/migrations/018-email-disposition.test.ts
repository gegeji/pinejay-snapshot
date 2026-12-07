import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyMigrations } from './index.js';

let tmpDir: string;
let db: Database.Database;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-feed-migration-018-'));
  db = new Database(path.join(tmpDir, 'feed.db'));
});

afterEach(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('feed migration 018', () => {
  it('backfills summarized rows and leaves every other column untouched', () => {
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);`);
    applyMigrationsUpTo(db, 17);

    db.exec(`
      INSERT INTO email_items(account,account_label,message_id,from_email,subject,body,received_at,fetched_at,summarized_at,urgent_pushed_at)
        VALUES
          ('inbox','Inbox','done','a@example.test','Done','Body','2026-09-01T00:00:00.000Z','2026-09-01T00:01:00.000Z','2026-09-01T09:00:00.000Z',NULL),
          ('inbox','Inbox','open','b@example.test','Open','Body','2026-09-02T00:00:00.000Z','2026-09-02T00:01:00.000Z',NULL,'2026-09-02T00:02:00.000Z');
    `);
    const before = db.prepare('SELECT * FROM email_items ORDER BY id').all();

    applyMigrations(db);

    expect(db.prepare('SELECT MAX(version) AS version FROM schema_version').get()).toEqual({ version: 23 });
    const after = db.prepare('SELECT * FROM email_items ORDER BY id').all() as Array<Record<string, unknown>>;
    expect(after).toEqual([
      {
        ...(before[0] as object),
        disposition: 'summarized',
        disposition_at: '2026-09-01T09:00:00.000Z',
        disposition_reason: null,
        disposition_actor: null,
        digest_pending_rounds: 0,
      },
      {
        ...(before[1] as object),
        disposition: null,
        disposition_at: null,
        disposition_reason: null,
        disposition_actor: null,
        digest_pending_rounds: 0,
      },
    ]);
    expect(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_email_items_%' ORDER BY name")
        .all(),
    ).toEqual(expect.arrayContaining([{ name: 'idx_email_items_pending' }]));
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_email_items_unsummarized'").get(),
    ).toBeUndefined();
    expect(() => db.prepare("UPDATE email_items SET disposition='archived' WHERE message_id='open'").run()).toThrow(
      /CHECK constraint failed/,
    );
  });
});

function applyMigrationsUpTo(target: Database.Database, lastVersion: number): void {
  const later = Array.from({ length: 100 }, (_, index) => lastVersion + 1 + index);
  const mark = target.prepare("INSERT INTO schema_version VALUES (?, 'pending', 'x')");
  for (const version of later) mark.run(version);
  applyMigrations(target);
  target.prepare('DELETE FROM schema_version WHERE version > ?').run(lastVersion);
}
