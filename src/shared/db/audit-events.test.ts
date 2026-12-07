import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import { closeDb } from './connection.js';
import { getAuditEvents, getAuditEventsForTarget, recordAuditEvent, runAuditedOperation } from './audit-events.js';
import { initMigratedTestDb } from './__tests__/migrated-test-db.js';

beforeEach(() => {
  initMigratedTestDb();
});

afterEach(() => {
  vi.useRealTimers();
  closeDb();
});

describe('audit events db helper', () => {
  it('records an event with generated id, created_at, defaults, and stringified metadata', () => {
    const row = recordAuditEvent({
      actorKind: 'host',
      actorId: 'test-suite',
      action: 'pause_task',
      status: 'succeeded',
      targetKind: 'task',
      targetId: 'task-1',
      summary: 'paused task-1',
      metadata: { reason: 'manual' },
    });

    expect(row.id).toMatch(/^audit-\d+-[a-z0-9]+$/);
    expect(row.metadata_json).toBe(JSON.stringify({ reason: 'manual' }));
    expect(row.redaction_level).toBe('standard');
    expect(row.created_at).toMatch(/T/);

    const events = getAuditEvents({ limit: 10 });
    expect(events).toHaveLength(1);
    expect(events[0].action).toBe('pause_task');
  });

  it('truncates long diff fields and marks redaction metadata', () => {
    const long = 'x'.repeat(40_000);
    const row = recordAuditEvent({
      actorKind: 'agent',
      actorId: 'system_hermes',
      action: 'patch_file',
      status: 'succeeded',
      targetKind: 'file',
      targetPath: 'hermes_insights.md',
      beforeDiff: long,
      afterDiff: long,
    });

    expect(row.before_diff?.length).toBeLessThan(33_000);
    expect(row.after_diff).toContain('[truncated');
    expect(JSON.parse(row.metadata_json).__audit_truncated).toBe(true);
  });

  it('records events when metadata contains unserializable values', () => {
    const circular: Record<string, unknown> = { reason: 'self-reference' };
    circular.self = circular;

    const bigintRow = recordAuditEvent({
      actorKind: 'host',
      actorId: 'test-suite',
      action: 'metadata_bigint',
      status: 'succeeded',
      targetKind: 'task',
      metadata: { count: 1n },
    });
    const circularRow = recordAuditEvent({
      actorKind: 'host',
      actorId: 'test-suite',
      action: 'metadata_circular',
      status: 'succeeded',
      targetKind: 'task',
      metadata: circular,
    });

    expect(() => JSON.parse(bigintRow.metadata_json)).not.toThrow();
    expect(() => JSON.parse(circularRow.metadata_json)).not.toThrow();
    expect(JSON.parse(bigintRow.metadata_json).__audit_metadata_error).toContain('Do not know how to serialize');
    expect(JSON.parse(circularRow.metadata_json).__audit_metadata_error).toContain('circular');
  });

  it('preserves truncation metadata when metadata serialization fails', () => {
    const long = 'x'.repeat(40_000);
    const row = recordAuditEvent({
      actorKind: 'agent',
      actorId: 'system_hermes',
      action: 'metadata_error_with_truncation',
      status: 'succeeded',
      targetKind: 'file',
      beforeDiff: long,
      metadata: { count: 1n },
    });

    const metadata = JSON.parse(row.metadata_json);
    expect(metadata.__audit_metadata_error).toBeTypeOf('string');
    expect(metadata.__audit_truncated).toBe(true);
  });

  it('records events when metadata serializes to a non-string', () => {
    const row = recordAuditEvent({
      actorKind: 'host',
      actorId: 'test-suite',
      action: 'metadata_tojson_undefined',
      status: 'succeeded',
      targetKind: 'task',
      metadata: { toJSON: () => undefined },
    });

    const metadata = JSON.parse(row.metadata_json);
    expect(metadata.__audit_metadata_error).toBe('metadata serialized to non-string');
  });

  it('preserves truncation metadata when metadata serializes to a non-string', () => {
    const long = 'x'.repeat(40_000);
    const row = recordAuditEvent({
      actorKind: 'agent',
      actorId: 'system_hermes',
      action: 'metadata_tojson_undefined_with_truncation',
      status: 'succeeded',
      targetKind: 'file',
      beforeDiff: long,
      metadata: { toJSON: () => undefined },
    });

    const metadata = JSON.parse(row.metadata_json);
    expect(metadata.__audit_metadata_error).toBe('metadata serialized to non-string');
    expect(metadata.__audit_truncated).toBe(true);
  });

  it('queries by target and operation id', () => {
    recordAuditEvent({
      actorKind: 'host',
      actorId: 'runtime-board',
      action: 'cancel_task',
      status: 'requested',
      targetKind: 'task',
      targetId: 'task-2',
      operationId: 'op-1',
    });

    expect(getAuditEventsForTarget('task', 'task-2')).toHaveLength(1);
    expect(getAuditEvents({ operationId: 'op-1' })).toHaveLength(1);
  });

  it('normalizes invalid and excessive query limits', () => {
    for (let i = 0; i < 101; i += 1) {
      recordAuditEvent({
        actorKind: 'host',
        actorId: 'test-suite',
        action: `limit_${i}`,
        status: 'succeeded',
        targetKind: 'task',
        targetId: 'task-limit',
      });
    }

    expect(getAuditEvents({ limit: -1 })).toHaveLength(100);
    expect(getAuditEvents({ limit: 0 })).toHaveLength(100);
    expect(getAuditEvents({ limit: 1.5 })).toHaveLength(100);
    expect(getAuditEvents({ limit: Number.POSITIVE_INFINITY })).toHaveLength(100);
    expect(getAuditEvents({ limit: 10_000 })).toHaveLength(101);
    expect(getAuditEventsForTarget('task', 'task-limit', -1)).toHaveLength(100);
    expect(getAuditEventsForTarget('task', 'task-limit', 0)).toHaveLength(100);
    expect(getAuditEventsForTarget('task', 'task-limit', 1.5)).toHaveLength(100);
  });

  it('returns later inserted rows first when timestamps match', () => {
    const timestamp = '2026-05-08T00:00:00.000Z';
    vi.useFakeTimers({ now: new Date(timestamp) });

    recordAuditEvent({
      actorKind: 'host',
      actorId: 'test-suite',
      action: 'same_timestamp_first',
      status: 'requested',
      targetKind: 'task',
      targetId: 'task-same-time',
      timestamp,
    });
    recordAuditEvent({
      actorKind: 'host',
      actorId: 'test-suite',
      action: 'same_timestamp_second',
      status: 'succeeded',
      targetKind: 'task',
      targetId: 'task-same-time',
      timestamp,
    });

    expect(getAuditEvents({ limit: 2 }).map((e) => e.action)).toEqual([
      'same_timestamp_second',
      'same_timestamp_first',
    ]);
    expect(getAuditEventsForTarget('task', 'task-same-time').map((e) => e.action)).toEqual([
      'same_timestamp_second',
      'same_timestamp_first',
    ]);
  });

  it('records failed audited operations before rethrowing', async () => {
    await expect(
      runAuditedOperation(
        {
          actorKind: 'host',
          actorId: 'test-suite',
          action: 'dangerous_change',
          targetKind: 'config',
          targetId: 'cfg-1',
        },
        async () => {
          throw new Error('boom');
        },
      ),
    ).rejects.toThrow('boom');

    const events = getAuditEvents({ limit: 10 });
    expect(events.map((e) => e.status)).toEqual(['failed', 'requested']);
  });
});
