import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration058AddNmemCapabilityMode: Migration = {
  version: 58,
  name: 'nmem-capability-mode',
  up(db: Database.Database): void {
    const existing = new Set(
      (db.prepare('PRAGMA table_info(nmem_scope_settings)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!existing.has('capability_mode')) {
      db.exec("ALTER TABLE nmem_scope_settings ADD COLUMN capability_mode TEXT NOT NULL DEFAULT 'inherit'");
    }
  },
};
