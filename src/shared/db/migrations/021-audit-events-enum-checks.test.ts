import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';

import { migration021RebuildAuditEventsWithEnumChecks } from './021-audit-events-enum-checks.js';

function createLegacyAuditEvents(db: Database.Database): void {
  db.exec(`
    CREATE TABLE schema_version (
      version INTEGER PRIMARY KEY,
      name    TEXT NOT NULL,
      applied TEXT NOT NULL
    );

    INSERT INTO schema_version (version, name, applied)
      VALUES (1, 'audit-events', '2026-05-08T00:00:00.000Z');

    CREATE TABLE audit_events (
      id                 TEXT PRIMARY KEY,
      timestamp          TEXT NOT NULL,
      actor_kind         TEXT NOT NULL,
      actor_id           TEXT NOT NULL,
      actor_display      TEXT,
      action             TEXT NOT NULL,
      status             TEXT NOT NULL,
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
      redaction_level    TEXT NOT NULL DEFAULT 'standard',
      created_at         TEXT NOT NULL
    );

    INSERT INTO audit_events (
      id,
      timestamp,
      actor_kind,
      actor_id,
      action,
      status,
      target_kind,
      metadata_json,
      redaction_level,
      created_at
    ) VALUES (
      'audit-valid',
      '2026-05-08T00:00:00.000Z',
      'user',
      'user:1',
      'test.action',
      'succeeded',
      'test-target',
      '{}',
      'standard',
      '2026-05-08T00:00:00.000Z'
    );
  `);
}

function insertAuditEvent(db: Database.Database, overrides: Record<string, string>): void {
  const row = {
    id: `audit-${Math.random()}`,
    timestamp: '2026-05-08T00:00:00.000Z',
    actor_kind: 'user',
    actor_id: 'user:1',
    action: 'test.action',
    status: 'succeeded',
    target_kind: 'test-target',
    metadata_json: '{}',
    redaction_level: 'standard',
    created_at: '2026-05-08T00:00:00.000Z',
    ...overrides,
  };

  db.prepare(
    `INSERT INTO audit_events (
      id,
      timestamp,
      actor_kind,
      actor_id,
      action,
      status,
      target_kind,
      metadata_json,
      redaction_level,
      created_at
    ) VALUES (
      @id,
      @timestamp,
      @actor_kind,
      @actor_id,
      @action,
      @status,
      @target_kind,
      @metadata_json,
      @redaction_level,
      @created_at
    )`,
  ).run(row);
}

describe('migration021RebuildAuditEventsWithEnumChecks audit-events-enum-checks', () => {
  it('repairs a legacy unconstrained audit_events table and preserves valid rows', () => {
    const db = new Database(':memory:');
    createLegacyAuditEvents(db);

    migration021RebuildAuditEventsWithEnumChecks.up(db);

    const validRow = db
      .prepare("SELECT id, actor_kind, status, redaction_level FROM audit_events WHERE id = 'audit-valid'")
      .get() as { id: string; actor_kind: string; status: string; redaction_level: string } | undefined;
    expect(validRow).toEqual({
      id: 'audit-valid',
      actor_kind: 'user',
      status: 'succeeded',
      redaction_level: 'standard',
    });
    expect(() => insertAuditEvent(db, { actor_kind: 'invalid-actor' })).toThrow();
    expect(() => insertAuditEvent(db, { status: 'invalid-status' })).toThrow();
    expect(() => insertAuditEvent(db, { redaction_level: 'invalid-redaction' })).toThrow();

    db.close();
  });

  it('is idempotent', () => {
    const db = new Database(':memory:');
    createLegacyAuditEvents(db);

    migration021RebuildAuditEventsWithEnumChecks.up(db);
    migration021RebuildAuditEventsWithEnumChecks.up(db);

    const count = db.prepare('SELECT COUNT(*) AS n FROM audit_events').get() as { n: number };
    expect(count.n).toBe(1);
    expect(() => insertAuditEvent(db, { actor_kind: 'invalid-actor' })).toThrow();

    db.close();
  });
});
