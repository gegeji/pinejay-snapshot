import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration056AddWidgetSoftDelete: Migration = {
  version: 56,
  name: 'widget-soft-delete',
  up: (db: Database.Database) => {
    db.exec(`
      ALTER TABLE widgets ADD COLUMN deleted_at INTEGER;
    `);
  },
};
