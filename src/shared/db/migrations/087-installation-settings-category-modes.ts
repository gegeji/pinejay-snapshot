import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration087CreateInstallationConfigCategoryModes: Migration = {
  version: 87,
  name: 'installation-settings-category-modes',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS installation_config_category_modes (
        category    TEXT PRIMARY KEY,
        reader_mode TEXT NOT NULL CHECK (reader_mode IN ('legacy', 'revision')),
        switched_against_revision_id TEXT REFERENCES installation_config_revisions(id),
        updated_at  TEXT NOT NULL
      );
    `);
  },
};
