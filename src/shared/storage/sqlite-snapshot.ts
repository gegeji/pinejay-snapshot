import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type SqliteSnapshotResult = { ok: true } | { ok: false; error: string };

export function existingDatabaseUri(dbPath: string): string {
  const encoded = path.resolve(dbPath).split(path.sep).map(encodeURIComponent).join('/');
  return `file:${encoded}?mode=rw`;
}

export function quoteSqliteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1');

export function isSqliteDatabaseFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(SQLITE_HEADER.length);
    const read = fs.readSync(fd, header, 0, header.length, 0);
    return read === header.length && header.equals(SQLITE_HEADER);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function sqliteSidecarPaths(dbPath: string): string[] {
  return [`${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`];
}

export function removeStaleSqliteSidecars(dbPath: string): string[] {
  const removed: string[] = [];
  for (const sidecar of sqliteSidecarPaths(dbPath)) {
    if (fs.existsSync(sidecar) || isDanglingSymlink(sidecar)) {
      fs.rmSync(sidecar, { force: true });
      removed.push(sidecar);
    }
  }
  return removed;
}

function isDanglingSymlink(target: string): boolean {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

export function integrityProblems(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const rows = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
    return rows.map((row) => row.integrity_check).filter((value) => value !== 'ok');
  } finally {
    db.close();
  }
}

export type SqliteMirrorResult = { ok: true; changed: boolean; sha256: string } | { ok: false; error: string };

const COMPARE_CHUNK_BYTES = 1 << 20;

function fileEquals(filePath: string, expected: Buffer): boolean {
  let fd: number;
  try {
    if (fs.statSync(filePath).size !== expected.length) return false;
    fd = fs.openSync(filePath, 'r');
  } catch {
    return false;
  }
  try {
    const chunk = Buffer.alloc(COMPARE_CHUNK_BYTES);
    for (let offset = 0; offset < expected.length; offset += COMPARE_CHUNK_BYTES) {
      const read = fs.readSync(fd, chunk, 0, COMPARE_CHUNK_BYTES, offset);
      if (!chunk.subarray(0, read).equals(expected.subarray(offset, offset + read))) return false;
    }
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

export function mirrorSqliteDatabase(src: string, dest: string): SqliteMirrorResult {
  let snapshot: Buffer;
  try {
    // With a `-wal` present, open read-only: a read-write connection that ends
    // up last to close checkpoints the WAL into the source, so the backup would
    // rewrite idle databases it only meant to read. Without a `-wal` there is
    // nothing to checkpoint, and read-write avoids leaving the empty `-wal` and
    // `-shm` a read-only open would create.
    const db = new Database(src, { fileMustExist: true, readonly: fs.existsSync(`${src}-wal`) });
    try {
      snapshot = db.serialize();
    } finally {
      db.close();
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  snapshot[18] = 1;
  snapshot[19] = 1;
  const sha256 = crypto.createHash('sha256').update(snapshot).digest('hex');

  if (fileEquals(dest, snapshot)) return { ok: true, changed: false, sha256 };

  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp`;
  fs.writeFileSync(tmp, snapshot);
  try {
    const problems = integrityProblems(tmp);
    if (problems.length > 0) {
      fs.rmSync(tmp, { force: true });
      return { ok: false, error: `integrity_check failed: ${problems.slice(0, 5).join('; ')}` };
    }
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    return { ok: false, error: `integrity_check could not run: ${err instanceof Error ? err.message : String(err)}` };
  }
  fs.renameSync(tmp, dest);
  return { ok: true, changed: true, sha256 };
}

export function pageSnapshotSqliteDatabase(src: string, dest: string): SqliteSnapshotResult {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const work = fs.mkdtempSync(path.join(path.dirname(dest), '.page-snapshot-'));
  const copy = path.join(work, 'snapshot.db');
  try {
    try {
      execFileSync(
        'sqlite3',
        [
          '-cmd',
          '.timeout 10000',
          existingDatabaseUri(src),
          'BEGIN',
          'SELECT count(*) FROM sqlite_schema',
          ".backup 'snapshot.db'",
          'COMMIT',
        ],
        { cwd: work, stdio: ['ignore', 'ignore', 'pipe'] },
      );
    } catch (err) {
      const stderr =
        err && typeof err === 'object' && 'stderr' in err ? String((err as { stderr?: Buffer }).stderr ?? '') : '';
      return { ok: false, error: stderr.trim() || (err instanceof Error ? err.message : String(err)) };
    }
    const fd = fs.openSync(copy, 'r+');
    try {
      fs.writeSync(fd, Buffer.from([1, 1]), 0, 2, 18);
    } finally {
      fs.closeSync(fd);
    }
    try {
      const problems = integrityProblems(copy);
      if (problems.length > 0)
        return { ok: false, error: `integrity_check failed: ${problems.slice(0, 5).join('; ')}` };
    } catch (err) {
      return { ok: false, error: `integrity_check could not run: ${err instanceof Error ? err.message : String(err)}` };
    }
    fs.renameSync(copy, dest);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

export function snapshotSqliteDatabase(src: string, dest: string): SqliteSnapshotResult {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    execFileSync('sqlite3', [existingDatabaseUri(src), `VACUUM INTO ${quoteSqliteLiteral(dest)}`], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  } catch (err) {
    const stderr =
      err && typeof err === 'object' && 'stderr' in err ? String((err as { stderr?: Buffer }).stderr ?? '') : '';
    return { ok: false, error: stderr.trim() || (err instanceof Error ? err.message : String(err)) };
  }
  try {
    const problems = integrityProblems(dest);
    if (problems.length > 0) {
      fs.rmSync(dest, { force: true });
      return { ok: false, error: `integrity_check failed: ${problems.slice(0, 5).join('; ')}` };
    }
  } catch (err) {
    fs.rmSync(dest, { force: true });
    return { ok: false, error: `integrity_check could not run: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { ok: true };
}

const REPLACE_MARKER = '.restoring-';
const SET_ASIDE_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

function setAsidePath(temp: string, suffix: (typeof SET_ASIDE_SUFFIXES)[number]): string {
  return `${temp}.old${suffix}`;
}

function pathExists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function syncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EISDIR' && code !== 'EINVAL' && code !== 'EPERM' && code !== 'ENOTSUP') throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function removeTemporaryCopy(temp: string): void {
  fs.rmSync(temp, { force: true });
  for (const sidecar of sqliteSidecarPaths(temp)) fs.rmSync(sidecar, { force: true });
}

export function replaceSqliteDatabase(src: string, dest: string): SqliteSnapshotResult {
  const dir = path.dirname(dest);
  fs.mkdirSync(dir, { recursive: true });
  const temp = `${dest}${REPLACE_MARKER}${crypto.randomBytes(8).toString('hex')}`;
  const setAside: Array<{ original: string; aside: string }> = [];
  let replaced = false;
  try {
    fs.copyFileSync(src, temp, fs.constants.COPYFILE_EXCL);
    if (!isSqliteDatabaseFile(temp)) return { ok: false, error: 'not a SQLite database' };
    const fd = fs.openSync(temp, 'r+');
    try {
      fs.writeSync(fd, Buffer.from([1, 1]), 0, 2, 18);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      const problems = integrityProblems(temp);
      if (problems.length > 0) {
        return { ok: false, error: `integrity_check failed: ${problems.slice(0, 5).join('; ')}` };
      }
    } catch (err) {
      return { ok: false, error: `integrity_check could not run: ${err instanceof Error ? err.message : String(err)}` };
    }

    syncDirectory(dir);
    for (const suffix of SET_ASIDE_SUFFIXES) {
      const original = `${dest}${suffix}`;
      if (!pathExists(original)) continue;
      const aside = setAsidePath(temp, suffix);
      fs.renameSync(original, aside);
      setAside.push({ original, aside });
    }
    syncDirectory(dir);
    fs.renameSync(temp, dest);
    replaced = true;
    syncDirectory(dir);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (replaced) {
      for (const { aside } of setAside) fs.rmSync(aside, { force: true });
    } else {
      let restoredAll = true;
      for (const { original, aside } of setAside.reverse()) {
        try {
          fs.renameSync(aside, original);
        } catch {
          restoredAll = false;
        }
      }
      if (restoredAll) {
        if (setAside.length > 0) syncDirectory(dir);
        removeTemporaryCopy(temp);
      }
    }
  }
}

export function recoverInterruptedSqliteReplace(dest: string): string[] {
  const dir = path.dirname(dest);
  const prefix = `${path.basename(dest)}${REPLACE_MARKER}`;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const temps = new Set<string>();
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const id = name.slice(prefix.length).split(/[.-]/)[0];
    if (id) temps.add(path.join(dir, `${prefix}${id}`));
  }

  const handled: string[] = [];
  for (const temp of [...temps].sort()) {
    const asides = SET_ASIDE_SUFFIXES.map((suffix) => ({
      original: `${dest}${suffix}`,
      aside: setAsidePath(temp, suffix),
    })).filter(({ aside }) => pathExists(aside));
    if (pathExists(temp)) {
      for (const { original, aside } of asides) {
        if (pathExists(original)) {
          throw new Error(
            `cannot finish an interrupted restore of ${dest}: both ${aside} and ${original} exist; ` +
              'move the one that does not belong to the database away and retry',
          );
        }
      }
      for (const { original, aside } of asides) fs.renameSync(aside, original);
      syncDirectory(dir);
      removeTemporaryCopy(temp);
    } else {
      for (const { aside } of asides) fs.rmSync(aside, { force: true });
      for (const sidecar of sqliteSidecarPaths(temp)) fs.rmSync(sidecar, { force: true });
    }
    handled.push(temp);
  }
  return handled;
}
