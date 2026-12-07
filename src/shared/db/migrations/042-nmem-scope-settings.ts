import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

export const migration042CreateNmemScopeSettings: Migration = {
  version: 42,
  name: 'nmem-scope-settings',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS nmem_scope_settings (
        scope_type TEXT NOT NULL CHECK (scope_type IN ('default', 'logical_channel', 'messaging_group')),
        scope_id   TEXT NOT NULL,
        export_mode TEXT NOT NULL DEFAULT 'inherit' CHECK (export_mode IN ('inherit', 'enabled', 'disabled')),
        working_memory_mode TEXT NOT NULL DEFAULT 'inherit' CHECK (working_memory_mode IN ('inherit', 'enabled', 'disabled')),
        space TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope_type, scope_id),
        CHECK (
          (scope_type = 'default' AND scope_id = '')
          OR (scope_type != 'default' AND scope_id != '')
        )
      );
      CREATE INDEX IF NOT EXISTS idx_nmem_scope_settings_scope
        ON nmem_scope_settings(scope_type, scope_id);
    `);
  },
};
