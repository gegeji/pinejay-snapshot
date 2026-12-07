import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

export const migration041CreateNmemExportCursor: Migration = {
  version: 41,
  name: 'nmem-export-cursor',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS nmem_export_cursor (
        session_id     TEXT PRIMARY KEY,
        last_seq       INTEGER NOT NULL DEFAULT 0,
        thread_created INTEGER NOT NULL DEFAULT 0,
        last_pushed_at TEXT,
        updated_at     TEXT NOT NULL
      )
    `);
  },
};
