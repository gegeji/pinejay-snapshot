import fs from 'fs';
import os from 'os';
import path from 'path';

import Database from 'better-sqlite3';

import { log } from '../../shared/log.js';
import { eudicHost } from './host-context.js';

export interface DictEntry {
  def: string;
  ipa: string;
}

let resolved = false;
let db: Database.Database | null = null;
let stmt: Database.Statement | null = null;

function resolveDbPath(): string {
  const sources = eudicHost.get();
  if (sources.eslIndexDb) return sources.eslIndexDb;
  const home = sources.home() || os.homedir();
  if (!home) return '';
  const base = path.join(home, 'Library', 'Application Support');
  for (const app of ['com.raycast.macos', 'com.raycast-x.macos']) {
    const p = path.join(base, app, 'extensions', 'esl-lookup', 'index.sqlite');
    if (fs.existsSync(p)) return p;
  }
  return '';
}

function ensureStmt(): Database.Statement | null {
  if (resolved) return stmt;
  resolved = true;
  const dbPath = resolveDbPath();
  if (!dbPath) return null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    stmt = db.prepare(
      `SELECT MAX(ipa_uk) AS ipa,
              (SELECT subtitle FROM entries WHERE headword = ? AND sense_idx = 0) AS def
         FROM entries
        WHERE headword = ?`,
    );
  } catch (err) {
    log.warn('esl dict index open failed', { dbPath, message: err instanceof Error ? err.message : String(err) });
    stmt = null;
  }
  return stmt;
}

export function lookupHeadword(word: string): DictEntry | null {
  const s = ensureStmt();
  if (!s) return null;
  const key = word.trim().toLowerCase();
  if (!key) return null;
  try {
    const row = s.get(key, key) as { ipa: string | null; def: string | null } | undefined;
    if (!row || !row.def) return null;
    return { def: row.def.trim(), ipa: (row.ipa ?? '').trim() };
  } catch {
    return null;
  }
}

export function dictIndexAvailable(): boolean {
  return ensureStmt() !== null;
}

export function __resetDictIndexForTest(): void {
  try {
    db?.close();
  } catch {}
  db = null;
  stmt = null;
  resolved = false;
}
