import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration015CreatePendingLogicalChannelBindings: Migration = {
  version: 15,
  name: 'pending-logical-channel-bindings',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pending_logical_channel_bindings (
        id                 TEXT PRIMARY KEY,
        channel_type       TEXT NOT NULL,
        platform_id        TEXT NOT NULL,
        thread_id          TEXT,
        messaging_group_id TEXT NOT NULL REFERENCES messaging_groups(id),
        original_message   TEXT NOT NULL,
        options_json       TEXT NOT NULL DEFAULT '{}',
        approver_user_id   TEXT NOT NULL,
        created_at         TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_lcb_unique_endpoint
        ON pending_logical_channel_bindings(channel_type, platform_id, COALESCE(thread_id, ''));
    `);
  },
};
