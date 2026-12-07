import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export function up(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS runtime_event_acks (
      dedupe_key TEXT PRIMARY KEY,
      emitted_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_acks_expires ON runtime_event_acks(expires_at);
  `);
}

export function down(db: Database.Database): void {
  db.exec(`
    DROP INDEX IF EXISTS idx_acks_expires;
    DROP TABLE IF EXISTS runtime_event_acks;
  `);
}

export const migration029CreateRuntimeEventAcks: Migration = {
  version: 29,
  name: 'runtime-event-acks',
  up,
};
