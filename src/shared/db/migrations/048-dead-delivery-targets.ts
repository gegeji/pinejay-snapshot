import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration048CreateDeadDeliveryTargets: Migration = {
  version: 48,
  name: 'dead-delivery-targets',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS dead_delivery_targets (
        channel_type TEXT NOT NULL,
        platform_id  TEXT NOT NULL,
        reason       TEXT NOT NULL,
        marked_at    TEXT NOT NULL,
        PRIMARY KEY (channel_type, platform_id)
      );
    `);
  },
};
