import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration138DropContainerAuthModeAndCodexModel: Migration = {
  version: 138,
  name: 'drop-container-config-auth-model-mirrors',
  up(db: Database.Database) {
    const columns = new Set(
      (db.prepare('PRAGMA table_info(container_configs)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (columns.has('auth_mode')) db.exec('ALTER TABLE container_configs DROP COLUMN auth_mode');
    if (columns.has('codex_model')) db.exec('ALTER TABLE container_configs DROP COLUMN codex_model');
  },
};
