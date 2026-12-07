import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration034AddWidgetPngCache: Migration = {
  version: 34,
  name: 'widget-png-cache',
  up: (db: Database.Database) => {
    db.exec(`
      ALTER TABLE widgets ADD COLUMN png_cache BLOB;
      ALTER TABLE widgets ADD COLUMN png_cached_at INTEGER;
    `);
  },
};
