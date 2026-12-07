import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration014CreateLogicalChannels: Migration = {
  version: 14,
  name: 'logical-channels',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS logical_channels (
        id             TEXT PRIMARY KEY,
        name           TEXT NOT NULL,
        kind           TEXT NOT NULL,
        agent_group_id TEXT NOT NULL REFERENCES agent_groups(id),
        created_at     TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS logical_channel_bindings (
        id                 TEXT PRIMARY KEY,
        logical_channel_id TEXT NOT NULL REFERENCES logical_channels(id),
        channel_type       TEXT NOT NULL,
        platform_id        TEXT NOT NULL,
        thread_id          TEXT,
        role               TEXT NOT NULL DEFAULT 'primary',
        created_at         TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_logical_channels_agent
        ON logical_channels(agent_group_id);
      CREATE INDEX IF NOT EXISTS idx_logical_channel_bindings_endpoint
        ON logical_channel_bindings(channel_type, platform_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_logical_channel_bindings_unique_endpoint
        ON logical_channel_bindings(channel_type, platform_id, COALESCE(thread_id, ''));
    `);

    const sessionCols = db.prepare("PRAGMA table_info('sessions')").all() as Array<{ name: string }>;
    if (!sessionCols.some((c) => c.name === 'logical_channel_id')) {
      db.exec(`ALTER TABLE sessions ADD COLUMN logical_channel_id TEXT REFERENCES logical_channels(id)`);
    }

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sessions_logical_channel
        ON sessions(agent_group_id, logical_channel_id, status);
    `);
  },
};
