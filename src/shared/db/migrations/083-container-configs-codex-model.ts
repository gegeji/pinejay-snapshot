import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration083AddContainerCodexModel: Migration = {
  version: 83,
  name: 'container-configs-codex-model',
  up(db: Database.Database) {
    const cols = db.prepare(`PRAGMA table_info(container_configs)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'codex_model')) {
      db.exec(`ALTER TABLE container_configs ADD COLUMN codex_model TEXT`);
    }
  },
};
