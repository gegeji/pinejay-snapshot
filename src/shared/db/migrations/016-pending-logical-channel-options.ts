import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration016AddPendingBindingOptions: Migration = {
  version: 16,
  name: 'pending-logical-channel-options',
  up: (db: Database.Database) => {
    const cols = db.prepare("PRAGMA table_info('pending_logical_channel_bindings')").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'options_json')) {
      db.exec(`ALTER TABLE pending_logical_channel_bindings ADD COLUMN options_json TEXT NOT NULL DEFAULT '{}'`);
    }
  },
};
