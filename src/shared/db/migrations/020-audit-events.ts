import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration020CreateAuditEvents: Migration = {
  version: 20,
  name: 'audit-events',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_events (
        id                 TEXT PRIMARY KEY,
        timestamp          TEXT NOT NULL,
        actor_kind         TEXT NOT NULL CHECK (actor_kind IN ('user', 'agent', 'host', 'system')),
        actor_id           TEXT NOT NULL,
        actor_display      TEXT,
        action             TEXT NOT NULL,
        status             TEXT NOT NULL CHECK (status IN ('requested', 'succeeded', 'failed', 'rejected', 'partial')),
        target_kind        TEXT NOT NULL,
        target_id          TEXT,
        target_path        TEXT,
        target_label       TEXT,
        operation_id       TEXT,
        causation_id       TEXT,
        session_id         TEXT,
        agent_group_id     TEXT,
        messaging_group_id TEXT,
        user_id            TEXT,
        summary            TEXT,
        before_diff        TEXT,
        after_diff         TEXT,
        before_hash        TEXT,
        after_hash         TEXT,
        artifact_path      TEXT,
        metadata_json      TEXT NOT NULL DEFAULT '{}',
        redaction_level    TEXT NOT NULL DEFAULT 'standard' CHECK (redaction_level IN ('standard', 'sensitive', 'secret-redacted')),
        created_at         TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_events_timestamp
        ON audit_events(timestamp);
      CREATE INDEX IF NOT EXISTS idx_audit_events_actor
        ON audit_events(actor_kind, actor_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_audit_events_target
        ON audit_events(target_kind, target_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_audit_events_operation
        ON audit_events(operation_id);
      CREATE INDEX IF NOT EXISTS idx_audit_events_session
        ON audit_events(session_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_audit_events_agent_group
        ON audit_events(agent_group_id, timestamp);
    `);
  },
};
