import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';

import { migration020CreateAuditEvents } from './020-audit-events.js';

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

describe('migration020CreateAuditEvents audit-events', () => {
  it('creates audit_events and lookup indexes idempotently', () => {
    const db = new Database(':memory:');
    migration020CreateAuditEvents.up(db);
    migration020CreateAuditEvents.up(db);

    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'audit_events'").get() as
      { name: string } | undefined;
    expect(table?.name).toBe('audit_events');

    const columns = db.prepare("PRAGMA table_info('audit_events')").all() as Array<{ name: string }>;
    expect(columns.map((c) => c.name)).toEqual(
      expect.arrayContaining([
        'id',
        'timestamp',
        'actor_kind',
        'actor_id',
        'action',
        'status',
        'target_kind',
        'operation_id',
        'causation_id',
        'session_id',
        'agent_group_id',
        'metadata_json',
        'redaction_level',
        'created_at',
      ]),
    );

    const indexes = db.prepare("PRAGMA index_list('audit_events')").all() as Array<{ name: string }>;
    expect(indexes.map((i) => i.name)).toEqual(
      expect.arrayContaining([
        'idx_audit_events_timestamp',
        'idx_audit_events_actor',
        'idx_audit_events_target',
        'idx_audit_events_operation',
        'idx_audit_events_session',
        'idx_audit_events_agent_group',
      ]),
    );

    db.close();
  });

  it('rejects invalid actor_kind values', () => {
    const db = new Database(':memory:');
    migration020CreateAuditEvents.up(db);

    expect(() => insertAuditEvent(db, { actor_kind: 'invalid-actor' })).toThrow();

    db.close();
  });

  it('rejects invalid status values', () => {
    const db = new Database(':memory:');
    migration020CreateAuditEvents.up(db);

    expect(() => insertAuditEvent(db, { status: 'invalid-status' })).toThrow();

    db.close();
  });

  it('rejects invalid redaction_level values', () => {
    const db = new Database(':memory:');
    migration020CreateAuditEvents.up(db);

    expect(() => insertAuditEvent(db, { redaction_level: 'invalid-redaction' })).toThrow();

    db.close();
  });
});
