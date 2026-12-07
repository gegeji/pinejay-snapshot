import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration142AddWidgetReplacementLinks: Migration = {
  version: 142,
  name: 'widget-replacements',
  up: (db: Database.Database) => {
    db.exec(`
      ALTER TABLE widgets ADD COLUMN replaces_widget_id TEXT REFERENCES widgets(id);
      ALTER TABLE widgets ADD COLUMN replaced_by_widget_id TEXT REFERENCES widgets(id);
    `);
  },
};
