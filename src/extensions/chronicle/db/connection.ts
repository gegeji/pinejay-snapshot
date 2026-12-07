import { hash } from 'node:crypto';
import { existsSync, unlinkSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import Database, { type Database as DatabaseType } from 'better-sqlite3';

interface ConnectionConfig {
  dbPath: string;
}

let cfg: ConnectionConfig = { dbPath: '' };
let cached: DatabaseType | null = null;
let cachedReadonly: DatabaseType | null = null;
let pragmaApplied = false;

export function registerSqlFunctions(db: DatabaseType): void {
  db.function('chronicle_sha256', { deterministic: true }, (value: unknown) =>
    hash('sha256', value == null ? '' : String(value), 'hex'),
  );
}

export function chronicleDbPath(): string {
  if (!cfg.dbPath) throw new Error('chronicle.db path is not set; the Chronicle extension sets it up');
  return cfg.dbPath;
}

export function getWritableDb(): DatabaseType {
  if (cached === null) {
    const dbPath = chronicleDbPath();
    mkdirSync(path.dirname(dbPath), { recursive: true });
    cached = new Database(dbPath);
    registerSqlFunctions(cached);
    applyPragmasOnce(cached);
  }
  return cached;
}

export function getReadonlyDb(): DatabaseType {
  if (cachedReadonly === null) {
    cachedReadonly = new Database(chronicleDbPath(), { readonly: true });
    registerSqlFunctions(cachedReadonly);
    cachedReadonly.pragma('busy_timeout = 10000');
  }
  return cachedReadonly;
}

function applyPragmasOnce(db: DatabaseType): void {
  if (pragmaApplied) return;
  pragmaApplied = true;

  db.pragma('journal_mode = DELETE');
  db.pragma('busy_timeout = 10000');
  db.pragma('foreign_keys = ON');

  for (const suffix of ['-wal', '-shm']) {
    const p = cfg.dbPath + suffix;
    try {
      if (existsSync(p)) unlinkSync(p);
    } catch {}
  }
}

export function useChronicleDbAt(dbPath: string): void {
  cfg = { dbPath };
  _resetConnectionForTest();
}

export interface ConnectionTestConfig {
  dbPath?: string;
}

export function configureConnectionForTest(opts: ConnectionTestConfig): void {
  if (opts.dbPath !== undefined) cfg.dbPath = opts.dbPath;
  _resetConnectionForTest();
}

export function _resetConnectionForTest(): void {
  if (cached !== null) {
    try {
      cached.close();
    } catch {}
    cached = null;
  }
  if (cachedReadonly !== null) {
    try {
      cachedReadonly.close();
    } catch {}
    cachedReadonly = null;
  }
  pragmaApplied = false;
}

export function _setDbPathForTest(p: string): void {
  cfg = { dbPath: p };
  _resetConnectionForTest();
}
