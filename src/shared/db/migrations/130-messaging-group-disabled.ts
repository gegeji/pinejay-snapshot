import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration130AddMessagingGroupDisabledAt: Migration = {
  version: 130,
  name: 'messaging-group-disabled',
  up(db: Database.Database) {
    const columns = db.prepare('PRAGMA table_info(messaging_groups)').all() as Array<{ name: string }>;
    if (columns.some((column) => column.name === 'disabled_at')) return;
    db.exec('ALTER TABLE messaging_groups ADD COLUMN disabled_at TEXT');
  },
};
