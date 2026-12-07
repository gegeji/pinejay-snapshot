import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration084CreateTelegramPairings: Migration = {
  version: 84,
  name: 'telegram-pairings',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS telegram_pairings (
        code              TEXT PRIMARY KEY CHECK (length(code) = 4),
        intent_key        TEXT NOT NULL,
        intent_json       TEXT NOT NULL,
        created_at        TEXT NOT NULL,
        status            TEXT NOT NULL CHECK (status IN ('pending', 'registering', 'consumed', 'invalidated')),
        registration_json TEXT,
        consumed_json     TEXT,
        failure           TEXT,
        attempts_json     TEXT NOT NULL DEFAULT '[]'
      );

      CREATE INDEX IF NOT EXISTS idx_telegram_pairings_intent_status
        ON telegram_pairings(intent_key, status);

      CREATE TABLE IF NOT EXISTS telegram_pairing_metadata (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  },
};
