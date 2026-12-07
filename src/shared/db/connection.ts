import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

import { log } from '../log.js';

let _db: Database.Database | null = null;
const WAL_RETRY_TIMEOUT_MS = 5_000;
const WAL_RETRY_DELAY_MS = 25;
const synchronousWaitCell = new Int32Array(new SharedArrayBuffer(4));

function isSqliteContention(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED';
}

function enableWalWithRetry(db: Database.Database): void {
  const deadline = Date.now() + WAL_RETRY_TIMEOUT_MS;
  for (;;) {
    try {
      const mode = db.pragma('journal_mode = WAL', { simple: true });
      const normalizedMode = String(mode).toLowerCase();
      if (normalizedMode !== 'wal' && normalizedMode !== 'memory') {
        throw new Error(`SQLite refused WAL journal mode: ${String(mode)}`);
      }
      return;
    } catch (err) {
      if (!isSqliteContention(err) || Date.now() >= deadline) throw err;
      Atomics.wait(synchronousWaitCell, 0, 0, WAL_RETRY_DELAY_MS);
    }
  }
}

export function getDb(): Database.Database {
  if (!_db) throw new Error('Database not initialized. Call initDb() first.');
  return _db;
}

export function initDb(dbPath: string, options: { readonly?: boolean } = {}): Database.Database {
  if (!options.readonly) fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath, options.readonly ? { readonly: true, fileMustExist: true } : undefined);
  try {
    db.pragma('busy_timeout = 5000');
    if (!options.readonly) enableWalWithRetry(db);
    db.pragma('foreign_keys = ON');
    _db = db;
    log.info('Central DB initialized', { path: dbPath });
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

export function initTestDb(image?: Buffer): Database.Database {
  _db = new Database(image ?? ':memory:');
  _db.pragma('busy_timeout = 5000');
  _db.pragma('foreign_keys = ON');
  return _db;
}

export function closeDb(): void {
  _db?.close();
  _db = null;
}

export function hasTable(db: Database.Database, name: string): boolean {
  const row = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name = ? LIMIT 1`).get(name) as
    { '1': number } | undefined;
  return row !== undefined;
}
