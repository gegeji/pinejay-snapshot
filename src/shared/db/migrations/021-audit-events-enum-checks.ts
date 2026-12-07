import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

const AUDIT_EVENTS_COLUMNS = [
  'id',
  'timestamp',
  'actor_kind',
  'actor_id',
  'actor_display',
  'action',
  'status',
  'target_kind',
  'target_id',
  'target_path',
  'target_label',
  'operation_id',
  'causation_id',
  'session_id',
  'agent_group_id',
  'messaging_group_id',
  'user_id',
  'summary',
  'before_diff',
  'after_diff',
  'before_hash',
  'after_hash',
  'artifact_path',
  'metadata_json',
  'redaction_level',
  'created_at',
] as const;

const CREATE_AUDIT_EVENTS_TABLE = `
  CREATE TABLE audit_events (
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
`;

const CREATE_AUDIT_EVENTS_INDEXES = `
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
`;

function auditEventsHasEnumChecks(db: Database.Database): boolean {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'audit_events'").get() as
    { sql: string | null } | undefined;
  const sql = row?.sql ?? '';

  return (
    sql.includes("actor_kind IN ('user', 'agent', 'host', 'system')") &&
    sql.includes("status IN ('requested', 'succeeded', 'failed', 'rejected', 'partial')") &&
    sql.includes("redaction_level IN ('standard', 'sensitive', 'secret-redacted')")
  );
}

export const migration021RebuildAuditEventsWithEnumChecks: Migration = {
  version: 21,
  name: 'audit-events-enum-checks',
  up: (db: Database.Database) => {
    if (auditEventsHasEnumChecks(db)) return;

    const columns = AUDIT_EVENTS_COLUMNS.join(', ');

    db.exec(`
      DROP TABLE IF EXISTS audit_events_new;

      ${CREATE_AUDIT_EVENTS_TABLE.replace('CREATE TABLE audit_events', 'CREATE TABLE audit_events_new')}

      INSERT INTO audit_events_new (${columns})
        SELECT ${columns}
        FROM audit_events;

      DROP TABLE audit_events;
      ALTER TABLE audit_events_new RENAME TO audit_events;

      ${CREATE_AUDIT_EVENTS_INDEXES}
    `);
  },
};
