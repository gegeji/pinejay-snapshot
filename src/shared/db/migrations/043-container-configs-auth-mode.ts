import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

export const migration043AddContainerAuthMode: Migration = {
  version: 43,
  name: 'container-configs-auth-mode',
  up(db: Database.Database) {
    const cols = db.prepare("PRAGMA table_info('container_configs')").all() as Array<{ name: string }>;
    if (cols.some((c) => c.name === 'auth_mode')) return;

    db.prepare('ALTER TABLE container_configs ADD COLUMN auth_mode TEXT').run();
  },
};
