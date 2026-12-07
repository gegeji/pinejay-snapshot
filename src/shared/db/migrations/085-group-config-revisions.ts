import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration085CreateGroupConfigRevisions: Migration = {
  version: 85,
  name: 'group-config-revisions',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS group_config_revisions (
        id              TEXT PRIMARY KEY,
        agent_group_id  TEXT NOT NULL REFERENCES agent_groups(id) ON DELETE CASCADE,
        revision_number INTEGER NOT NULL,
        config_json     TEXT NOT NULL,
        config_sha256   TEXT NOT NULL,
        schema_version  INTEGER NOT NULL,
        actor           TEXT NOT NULL,
        source          TEXT NOT NULL,
        reason          TEXT,
        operation_id    TEXT NOT NULL,
        created_at      TEXT NOT NULL,
        UNIQUE (agent_group_id, revision_number),
        UNIQUE (agent_group_id, operation_id)
      );

      CREATE TABLE IF NOT EXISTS group_config_heads (
        agent_group_id      TEXT PRIMARY KEY REFERENCES agent_groups(id) ON DELETE CASCADE,
        desired_revision_id TEXT REFERENCES group_config_revisions(id) ON DELETE CASCADE,
        active_revision_id  TEXT REFERENCES group_config_revisions(id) ON DELETE CASCADE,
        reader_mode         TEXT NOT NULL DEFAULT 'legacy' CHECK (reader_mode IN ('legacy', 'revision')),
        updated_at          TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS group_config_activation_receipts (
        revision_id            TEXT PRIMARY KEY REFERENCES group_config_revisions(id) ON DELETE CASCADE,
        generated_input_sha256 TEXT NOT NULL,
        validator_version      INTEGER NOT NULL,
        validated_at           TEXT NOT NULL,
        operation_id           TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_group_config_revisions_group_created
        ON group_config_revisions(agent_group_id, created_at);
    `);
  },
};
