import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration098AddExplicitRuntimeRoutes: Migration = {
  version: 98,
  name: 'explicit-runtime-routes',
  up(db: Database.Database) {
    const configCols = db.prepare(`PRAGMA table_info(container_configs)`).all() as Array<{ name: string }>;
    if (!configCols.some((column) => column.name === 'runtime_routes')) {
      db.exec(`ALTER TABLE container_configs ADD COLUMN runtime_routes TEXT`);
    }

    const sessionCols = db.prepare(`PRAGMA table_info(sessions)`).all() as Array<{ name: string }>;
    if (!sessionCols.some((column) => column.name === 'runtime_route_id')) {
      db.exec(`ALTER TABLE sessions ADD COLUMN runtime_route_id TEXT`);
    }
  },
};
