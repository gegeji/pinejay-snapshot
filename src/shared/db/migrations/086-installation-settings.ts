import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration086CreateInstallationConfigRevisions: Migration = {
  version: 86,
  name: 'installation-settings',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS installation_config_revisions (
        id              TEXT PRIMARY KEY,
        revision_number INTEGER NOT NULL UNIQUE,
        config_json     TEXT NOT NULL,
        config_sha256   TEXT NOT NULL,
        schema_version  INTEGER NOT NULL,
        actor           TEXT NOT NULL,
        source          TEXT NOT NULL,
        reason          TEXT,
        operation_id    TEXT NOT NULL UNIQUE,
        created_at      TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS installation_config_head (
        id                  INTEGER PRIMARY KEY CHECK (id = 1),
        desired_revision_id TEXT REFERENCES installation_config_revisions(id) ON DELETE CASCADE,
        active_revision_id  TEXT REFERENCES installation_config_revisions(id) ON DELETE CASCADE,
        reader_mode         TEXT NOT NULL DEFAULT 'legacy' CHECK (reader_mode IN ('legacy', 'revision')),
        updated_at          TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS installation_config_shadow_mismatches (
        setting_key   TEXT PRIMARY KEY,
        legacy_value  TEXT,
        revision_value TEXT,
        observations  INTEGER NOT NULL DEFAULT 1,
        first_seen_at TEXT NOT NULL,
        last_seen_at  TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS installation_config_activation_receipts (
        revision_id       TEXT PRIMARY KEY REFERENCES installation_config_revisions(id) ON DELETE CASCADE,
        validator_version INTEGER NOT NULL,
        validated_at      TEXT NOT NULL,
        operation_id      TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_installation_config_revisions_created
        ON installation_config_revisions(created_at);
    `);
  },
};
