import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration124CreateDashboardAuthFallbacks: Migration = {
  version: 124,
  name: 'dashboard-auth-fallbacks',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS dashboard_totp (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        secret_envelope TEXT NOT NULL,
        last_used_step INTEGER NOT NULL,
        enabled_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dashboard_totp_pending (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        setup_id TEXT NOT NULL,
        secret_envelope TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dashboard_recovery_codes (
        digest TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        consumed_at TEXT
      );
      CREATE TABLE IF NOT EXISTS dashboard_auth_failures (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        window_start INTEGER NOT NULL,
        failures INTEGER NOT NULL,
        locked_until INTEGER NOT NULL DEFAULT 0
      );
    `);
  },
};
