import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration080AddNmemExportDualCursor: Migration = {
  version: 80,
  name: 'nmem-export-dual-cursor',
  up(db: Database.Database) {
    const columns = new Set(
      (db.prepare('PRAGMA table_info(nmem_export_cursor)').all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    if (!columns.has('last_in_seq')) {
      db.exec('ALTER TABLE nmem_export_cursor ADD COLUMN last_in_seq INTEGER');
    }
    if (!columns.has('last_out_seq')) {
      db.exec('ALTER TABLE nmem_export_cursor ADD COLUMN last_out_seq INTEGER');
    }
  },
};
