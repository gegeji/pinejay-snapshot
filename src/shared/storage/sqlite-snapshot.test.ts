import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  isSqliteDatabaseFile,
  pageSnapshotSqliteDatabase,
  recoverInterruptedSqliteReplace,
  removeStaleSqliteSidecars,
  replaceSqliteDatabase,
  snapshotSqliteDatabase,
} from './sqlite-snapshot.js';

const dirs: string[] = [];
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-sqlite-snapshot-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function openWriterWithUncheckpointedRow(dbPath: string): Database.Database {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE t (id TEXT PRIMARY KEY)`);
  db.prepare(`INSERT INTO t (id) VALUES ('checkpointed')`).run();
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.pragma('wal_autocheckpoint = 0');
  db.prepare(`INSERT INTO t (id) VALUES ('only-in-wal')`).run();
  return db;
}

describe('snapshotSqliteDatabase', () => {
  it('includes rows still in the write-ahead log and produces a checked single file', () => {
    const dir = tmpDir();
    const src = path.join(dir, 'src.db');
    const writer = openWriterWithUncheckpointedRow(src);
    try {
      expect(fs.statSync(`${src}-wal`).size).toBeGreaterThan(0);
      const dest = path.join(dir, 'out', 'copy.db');

      expect(snapshotSqliteDatabase(src, dest)).toEqual({ ok: true });

      expect(fs.existsSync(`${dest}-wal`)).toBe(false);
      const copy = new Database(dest, { readonly: true });
      expect(copy.prepare(`SELECT id FROM t ORDER BY id`).all()).toEqual([
        { id: 'checkpointed' },
        { id: 'only-in-wal' },
      ]);
      copy.close();
    } finally {
      writer.close();
    }
  });

  it('opens a source whose path holds URI and SQL metacharacters', () => {
    const dir = path.join(tmpDir(), "a b?c#d%20e'f");
    fs.mkdirSync(dir);
    const src = path.join(dir, 'src.db');
    const writer = openWriterWithUncheckpointedRow(src);
    try {
      const dest = path.join(dir, 'copy.db');
      expect(snapshotSqliteDatabase(src, dest)).toEqual({ ok: true });
      const copy = new Database(dest, { readonly: true });
      expect(copy.prepare(`SELECT COUNT(*) AS n FROM t`).get()).toEqual({ n: 2 });
      copy.close();
    } finally {
      writer.close();
    }
  });

  it('fails without creating a source database when the source is missing', () => {
    const dir = tmpDir();
    const result = snapshotSqliteDatabase(path.join(dir, 'missing.db'), path.join(dir, 'copy.db'));
    expect(result.ok).toBe(false);
    expect(fs.existsSync(path.join(dir, 'missing.db'))).toBe(false);
  });
});

describe('pageSnapshotSqliteDatabase', () => {
  it('copies rows still in the write-ahead log into a self-contained file, even where the shell would misparse the path', () => {
    const dir = tmpDir();
    const src = path.join(dir, 'feed.db');
    const writer = openWriterWithUncheckpointedRow(src);
    const destDir = path.join(dir, "it's here");
    const dest = path.join(destDir, 'copy.db');
    try {
      expect(pageSnapshotSqliteDatabase(src, dest)).toEqual({ ok: true });
    } finally {
      writer.close();
    }
    expect(fs.readFileSync(dest).subarray(18, 20)).toEqual(Buffer.from([1, 1]));
    const copy = new Database(dest, { readonly: true, fileMustExist: true });
    try {
      expect(copy.prepare('SELECT id FROM t ORDER BY id').all()).toEqual([
        { id: 'checkpointed' },
        { id: 'only-in-wal' },
      ]);
    } finally {
      copy.close();
    }
    expect(fs.readdirSync(destDir)).toEqual(['copy.db']);
  });

  it('fails without creating the source or leaving a partial copy when the source is missing', () => {
    const dir = tmpDir();
    const src = path.join(dir, 'missing.db');
    const dest = path.join(dir, 'out', 'copy.db');
    expect(pageSnapshotSqliteDatabase(src, dest).ok).toBe(false);
    expect(fs.existsSync(src)).toBe(false);
    expect(fs.readdirSync(path.dirname(dest))).toEqual([]);
  });
});

describe('isSqliteDatabaseFile', () => {
  it('detects databases by header, not by name', () => {
    const dir = tmpDir();
    const db = new Database(path.join(dir, 'viewpoints.bin'));
    db.exec('CREATE TABLE t (x)');
    db.close();
    fs.writeFileSync(path.join(dir, 'empty.db'), '');
    fs.writeFileSync(path.join(dir, 'notes.db'), 'plain text');

    expect(isSqliteDatabaseFile(path.join(dir, 'viewpoints.bin'))).toBe(true);
    expect(isSqliteDatabaseFile(path.join(dir, 'empty.db'))).toBe(false);
    expect(isSqliteDatabaseFile(path.join(dir, 'notes.db'))).toBe(false);
  });
});

describe('removeStaleSqliteSidecars', () => {
  it('prevents a replaced database log from being replayed onto the file put in its place', () => {
    const dir = tmpDir();
    const live = path.join(dir, 'live.db');
    const writer = openWriterWithUncheckpointedRow(live);
    const staleWal = fs.readFileSync(`${live}-wal`);
    writer.close();

    const replacement = path.join(dir, 'replacement.db');
    const other = new Database(replacement);
    other.exec(`CREATE TABLE t (id TEXT PRIMARY KEY)`);
    other.prepare(`INSERT INTO t (id) VALUES ('restored')`).run();
    other.close();

    fs.copyFileSync(replacement, live);
    fs.writeFileSync(`${live}-wal`, staleWal);

    expect(removeStaleSqliteSidecars(live)).toEqual([`${live}-wal`]);
    const restored = new Database(live, { readonly: true });
    expect(restored.prepare(`SELECT id FROM t`).all()).toEqual([{ id: 'restored' }]);
    restored.close();
  });
});

describe('replaceSqliteDatabase', () => {
  function makeDb(dbPath: string, id: string): void {
    const db = new Database(dbPath);
    db.pragma('journal_mode = DELETE');
    db.exec(`CREATE TABLE t (id TEXT PRIMARY KEY)`);
    db.prepare(`INSERT INTO t (id) VALUES (?)`).run(id);
    db.close();
  }

  function ids(dbPath: string): unknown[] {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      return db.prepare(`SELECT id FROM t ORDER BY id`).all();
    } finally {
      db.close();
    }
  }

  function liveWithSidecars(dir: string): { live: string; sidecars: Record<string, Buffer> } {
    const live = path.join(dir, 'live.db');
    makeDb(live, 'old');
    const sidecars: Record<string, Buffer> = {
      [`${live}-wal`]: Buffer.from('old wal'),
      [`${live}-shm`]: Buffer.from('old shm'),
      [`${live}-journal`]: Buffer.from('old journal'),
    };
    for (const [file, bytes] of Object.entries(sidecars)) fs.writeFileSync(file, bytes);
    return { live, sidecars };
  }

  function expectUntouched(live: string, liveBytes: Buffer, sidecars: Record<string, Buffer>): void {
    expect(fs.readFileSync(live)).toEqual(liveBytes);
    for (const [file, bytes] of Object.entries(sidecars)) expect(fs.readFileSync(file)).toEqual(bytes);
    expect(fs.readdirSync(path.dirname(live)).sort()).toEqual(
      ['live.db', 'live.db-journal', 'live.db-shm', 'live.db-wal', 'replacement.db'].sort(),
    );
  }

  it('swaps in the verified copy and removes the old logs that would be replayed onto it', () => {
    const dir = tmpDir();
    const { live } = liveWithSidecars(dir);
    const replacement = path.join(dir, 'replacement.db');
    makeDb(replacement, 'new');

    expect(replaceSqliteDatabase(replacement, live)).toEqual({ ok: true });

    expect(ids(live)).toEqual([{ id: 'new' }]);
    expect(fs.readFileSync(live).subarray(18, 20)).toEqual(Buffer.from([1, 1]));
    expect(fs.readdirSync(dir).sort()).toEqual(['live.db', 'replacement.db']);
  });

  it('creates the database when there was none', () => {
    const dir = tmpDir();
    const replacement = path.join(dir, 'replacement.db');
    makeDb(replacement, 'new');
    const live = path.join(dir, 'live.db');

    expect(replaceSqliteDatabase(replacement, live)).toEqual({ ok: true });
    expect(ids(live)).toEqual([{ id: 'new' }]);
  });

  it('leaves the live database and its logs as they were when writing the temporary copy fails', () => {
    const dir = tmpDir();
    const { live, sidecars } = liveWithSidecars(dir);
    const liveBytes = fs.readFileSync(live);
    const replacement = path.join(dir, 'replacement.db');
    makeDb(replacement, 'new');
    vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to) => {
      fs.writeFileSync(to as string, fs.readFileSync(from as string).subarray(0, 100));
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    });

    const result = replaceSqliteDatabase(replacement, live);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/ENOSPC/);
    expectUntouched(live, liveBytes, sidecars);
  });

  it('refuses a copy that fails the integrity check and leaves the live database as it was', () => {
    const dir = tmpDir();
    const { live, sidecars } = liveWithSidecars(dir);
    const liveBytes = fs.readFileSync(live);
    const replacement = path.join(dir, 'replacement.db');
    makeDb(replacement, 'new');
    const bytes = fs.readFileSync(replacement);
    const pageSize = bytes.readUInt16BE(16);
    bytes.fill(0xff, pageSize, pageSize * 2);
    fs.writeFileSync(replacement, bytes);

    const result = replaceSqliteDatabase(replacement, live);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/integrity_check|malformed|not a database/);
    expectUntouched(live, liveBytes, sidecars);
  });

  it('refuses a file that is not a SQLite database', () => {
    const dir = tmpDir();
    const { live, sidecars } = liveWithSidecars(dir);
    const liveBytes = fs.readFileSync(live);
    const replacement = path.join(dir, 'replacement.db');
    fs.writeFileSync(replacement, 'not a database at all, but long enough to have a header');

    expect(replaceSqliteDatabase(replacement, live).ok).toBe(false);
    expectUntouched(live, liveBytes, sidecars);
  });

  it('puts the old logs back and keeps the live database when the final rename fails', () => {
    const dir = tmpDir();
    const { live, sidecars } = liveWithSidecars(dir);
    const liveBytes = fs.readFileSync(live);
    const replacement = path.join(dir, 'replacement.db');
    makeDb(replacement, 'new');
    const realRename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === live) throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' });
      realRename(from, to);
    });

    const result = replaceSqliteDatabase(replacement, live);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/EIO/);
    expectUntouched(live, liveBytes, sidecars);
  });

  it('makes the temporary copy durable in its directory before moving any old log', () => {
    const dir = tmpDir();
    const { live } = liveWithSidecars(dir);
    const replacement = path.join(dir, 'replacement.db');
    makeDb(replacement, 'new');
    const events: string[] = [];
    const fdPaths = new Map<number, string>();
    const realOpen = fs.openSync;
    const realFsync = fs.fsyncSync;
    const realRename = fs.renameSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      const fd = (realOpen as (...args: unknown[]) => number)(target, ...rest);
      fdPaths.set(fd, String(target));
      return fd;
    }) as typeof fs.openSync);
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      if (fdPaths.get(fd as number) === dir) events.push('sync dir');
      realFsync(fd);
    });
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      events.push(String(to).includes('.old-') ? 'move log' : String(to) === live ? 'replace' : 'other');
      realRename(from, to);
    });

    expect(replaceSqliteDatabase(replacement, live)).toEqual({ ok: true });

    expect(events).toEqual(['sync dir', 'move log', 'move log', 'move log', 'sync dir', 'replace', 'sync dir']);
  });

  it('recovers a replacement interrupted before the rename: the old database keeps its logs', () => {
    const dir = tmpDir();
    const { live, sidecars } = liveWithSidecars(dir);
    const liveBytes = fs.readFileSync(live);
    const replacement = path.join(dir, 'replacement.db');
    makeDb(replacement, 'new');
    const temp = `${live}.restoring-0f1e2d3c`;
    fs.copyFileSync(replacement, temp);
    fs.renameSync(`${live}-wal`, `${temp}.old-wal`);
    fs.renameSync(`${live}-shm`, `${temp}.old-shm`);

    expect(recoverInterruptedSqliteReplace(live)).toEqual([temp]);

    expectUntouched(live, liveBytes, sidecars);
  });

  it('finishes a replacement interrupted after the rename by dropping the old logs it set aside', () => {
    const dir = tmpDir();
    const live = path.join(dir, 'live.db');
    makeDb(live, 'new');
    const temp = `${live}.restoring-interrupted`;
    fs.writeFileSync(`${temp}.old-wal`, 'old wal');
    fs.writeFileSync(`${temp}.old-journal`, 'old journal');

    expect(recoverInterruptedSqliteReplace(live)).toHaveLength(1);

    expect(fs.readdirSync(dir)).toEqual(['live.db']);
    expect(ids(live)).toEqual([{ id: 'new' }]);
  });

  it('refuses to guess when a set-aside log and a live log both exist', () => {
    const dir = tmpDir();
    const live = path.join(dir, 'live.db');
    makeDb(live, 'old');
    const temp = `${live}.restoring-interrupted`;
    fs.copyFileSync(live, temp);
    fs.writeFileSync(`${temp}.old-wal`, 'set aside');
    fs.writeFileSync(`${live}-wal`, 'written later');

    expect(() => recoverInterruptedSqliteReplace(live)).toThrow(/both/);
    expect(fs.readFileSync(`${live}-wal`, 'utf8')).toBe('written later');
    expect(fs.readFileSync(`${temp}.old-wal`, 'utf8')).toBe('set aside');
  });
});
