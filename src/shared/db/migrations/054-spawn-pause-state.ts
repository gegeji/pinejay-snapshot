import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

export const migration054CreateSpawnPauseState: Migration = {
  version: 54,
  name: 'spawn-pause-state',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS spawn_pause_state (
        id         TEXT PRIMARY KEY CHECK (id = 'global'),
        paused     INTEGER NOT NULL DEFAULT 0,
        reason     TEXT,
        actor_kind TEXT NOT NULL DEFAULT 'host' CHECK (actor_kind IN ('user', 'agent', 'host', 'system')),
        actor_id   TEXT,
        updated_at TEXT NOT NULL
      );
    `);
    db.prepare(
      `INSERT OR IGNORE INTO spawn_pause_state (id, paused, reason, actor_kind, actor_id, updated_at)
       VALUES ('global', 0, NULL, 'system', NULL, @updated_at)`,
    ).run({ updated_at: new Date().toISOString() });
  },
};
