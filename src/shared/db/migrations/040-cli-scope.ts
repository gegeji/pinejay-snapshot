import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

export const migration040AddContainerCliScope: Migration = {
  version: 40,
  name: 'cli-scope',
  up(db: Database.Database) {
    const cols = db.prepare("PRAGMA table_info('container_configs')").all() as Array<{ name: string }>;
    const hasCliScope = cols.some((c) => c.name === 'cli_scope');
    if (hasCliScope) return;

    db.prepare("ALTER TABLE container_configs ADD COLUMN cli_scope TEXT NOT NULL DEFAULT 'group'").run();
  },
};
