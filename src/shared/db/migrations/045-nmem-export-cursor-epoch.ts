import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration045AddNmemExportCursorEpoch: Migration = {
  version: 45,
  name: 'nmem-export-cursor-epoch',
  up(db: Database.Database) {
    const cols = new Set(
      (db.prepare('PRAGMA table_info(nmem_export_cursor)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!cols.has('epoch')) {
      db.exec('ALTER TABLE nmem_export_cursor ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0');
    }
  },
};
