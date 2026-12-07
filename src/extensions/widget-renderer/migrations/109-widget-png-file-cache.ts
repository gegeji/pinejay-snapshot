import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration109MoveWidgetPngCacheToFiles: Migration = {
  version: 109,
  name: 'widget-png-file-cache',
  up: (db: Database.Database) => {
    db.exec(`
      UPDATE widgets SET png_cache = NULL WHERE png_cache IS NOT NULL;
      ALTER TABLE widgets DROP COLUMN png_cache;
      ALTER TABLE widgets ADD COLUMN png_sha256 TEXT;
      UPDATE widgets
      SET png_cached_at = NULL, png_cached_html_revision = NULL, png_cached_state_version = NULL;
    `);
  },
};
