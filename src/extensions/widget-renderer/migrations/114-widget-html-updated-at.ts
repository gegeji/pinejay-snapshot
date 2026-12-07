import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration114AddWidgetHtmlUpdatedAt: Migration = {
  version: 114,
  name: 'widget-html-updated-at',
  up: (db: Database.Database) => {
    db.exec(`
      ALTER TABLE widgets ADD COLUMN html_updated_at INTEGER;
      UPDATE widgets SET html_updated_at = COALESCE(last_updated_at, created_at);
    `);
  },
};
