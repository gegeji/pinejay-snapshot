import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration107CreateDashboardPasskeys: Migration = {
  version: 107,
  name: 'dashboard-passkeys',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS dashboard_passkeys (
        credential_id TEXT PRIMARY KEY,
        public_key BLOB NOT NULL,
        sign_count INTEGER NOT NULL DEFAULT 0,
        transports TEXT,
        device_label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT
      );
      CREATE TABLE IF NOT EXISTS dashboard_webauthn_challenges (
        challenge TEXT PRIMARY KEY,
        purpose TEXT NOT NULL CHECK (purpose IN ('login', 'register', 'enroll')),
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_dashboard_webauthn_challenges_expiry
        ON dashboard_webauthn_challenges (expires_at);
      CREATE TABLE IF NOT EXISTS dashboard_passkey_operator (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        user_handle TEXT NOT NULL
      );
      INSERT OR IGNORE INTO dashboard_passkey_operator (id, user_handle)
        VALUES (1, lower(hex(randomblob(32))));
    `);
  },
};
