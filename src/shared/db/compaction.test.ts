import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { compactDatabaseAtStartup, compactionRuntimeEvent, sqliteTempDir } from './compaction.js';

let dir: string;
let dbPath: string;
let db: BetterSqlite3.Database;
const MB = 1024 * 1024;
const small = { minReclaimBytes: 1 * MB, minReclaimRatio: 0.25 };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compaction-'));
  dbPath = path.join(dir, 'v2.db');
  db = new BetterSqlite3(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, blob BLOB)');
  const insert = db.prepare('INSERT INTO t (blob) VALUES (?)');
  for (let i = 0; i < 8; i++) insert.run(Buffer.alloc(512 * 1024, i));
  db.pragma('wal_checkpoint(TRUNCATE)');
});
afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function freeMostPages() {
  db.exec('UPDATE t SET blob = NULL WHERE id > 1');
}

describe('compactDatabaseAtStartup', () => {
  test('does nothing while the freelist is below the threshold', () => {
    const result = compactDatabaseAtStartup(db, dbPath, small);
    expect(result.outcome).toBe('not-needed');
    expect(compactionRuntimeEvent('v2.db', result)).toBeNull();
  });

  test('vacuums a large freelist once; the next start finds nothing to do', () => {
    freeMostPages();
    const result = compactDatabaseAtStartup(db, dbPath, small);
    expect(result.outcome).toBe('vacuumed');
    if (result.outcome !== 'vacuumed') throw new Error('unreachable');
    expect(result.sizeAfterBytes).toBeLessThan(result.sizeBeforeBytes - 2 * MB);
    expect(db.pragma('freelist_count', { simple: true })).toBe(0);
    expect(fs.statSync(dbPath).size).toBe(result.sizeAfterBytes);
    expect(fs.statSync(`${dbPath}-wal`).size).toBe(0);
    expect((db.prepare('SELECT count(*) AS n FROM t').get() as { n: number }).n).toBe(8);
    expect(compactionRuntimeEvent('v2.db', result)).toMatchObject({
      severity: 'info',
      detail: { kind: 'storage.db-vacuumed', database: 'v2.db', elapsedMs: expect.any(Number) },
    });

    expect(compactDatabaseAtStartup(db, dbPath, small).outcome).toBe('not-needed');
  });

  test('skips VACUUM when free disk is short, and runs on a later start once space is back', () => {
    freeMostPages();
    const before = db.pragma('freelist_count', { simple: true });
    const skipped = compactDatabaseAtStartup(db, dbPath, { ...small, freeBytes: () => 1024 });
    expect(skipped.outcome).toBe('skipped-low-disk');
    expect(db.pragma('freelist_count', { simple: true })).toBe(before);
    expect(compactionRuntimeEvent('v2.db', skipped)).toMatchObject({
      severity: 'warn',
      detail: { kind: 'storage.db-vacuum-skipped', reason: 'low-disk', availableFreeBytes: 1024 },
    });

    expect(compactDatabaseAtStartup(db, dbPath, small).outcome).toBe('vacuumed');
  });

  test('counts both copies when the temp directory shares the database file system', () => {
    freeMostPages();
    const seen: Array<[string, number]> = [];
    const result = compactDatabaseAtStartup(db, dbPath, {
      ...small,
      tempDir: () => dir,
      freeBytes: (d) => {
        seen.push([d, 0]);
        return 0;
      },
    });
    expect(seen.map(([d]) => d)).toEqual([dir]);
    if (result.outcome !== 'skipped-low-disk') throw new Error('expected skip');
    const live = result.sizeBytes - result.reclaimableBytes;
    expect(result.requiredFreeBytes).toBe(2 * live + 256 * MB);
  });
});

describe('sqliteTempDir', () => {
  test('follows SQLite order: SQLITE_TMPDIR, then TMPDIR, then /var/tmp', () => {
    expect(sqliteTempDir({ SQLITE_TMPDIR: dir, TMPDIR: '/nonexistent' })).toBe(dir);
    expect(sqliteTempDir({ TMPDIR: dir })).toBe(dir);
    expect(sqliteTempDir({ TMPDIR: path.join(dir, 'missing') })).toBe('/var/tmp');
  });
});
