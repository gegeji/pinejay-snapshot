import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb } from '../src/shared/db/connection.js';
import { applyEventWriteFailedCleanup, groupEventWriteFailedRows } from './cleanup-event-write-failed.js';
import { initMigratedTestDb } from '../src/shared/db/__tests__/migrated-test-db.js';

const KIND = 'observability.event-write-failed';

beforeEach(() => {
  initMigratedTestDb();
});

afterEach(() => {
  closeDb();
});

let seq = 0;
function seedRow(
  originalKind: string,
  occurredAt: string,
  opts: { error?: string; severity?: string; detailJson?: string } = {},
): string {
  const id = `evt-seed-${seq++}`;
  const detailJson = opts.detailJson ?? JSON.stringify({ kind: KIND, originalKind, error: opts.error ?? `err-${id}` });
  getDb()
    .prepare(
      `INSERT INTO runtime_events (id, kind, severity, occurred_at, agent_group_id, session_id, task_id, causation_id, summary, detail_json, created_at)
       VALUES (@id, @kind, @severity, @occurred_at, NULL, NULL, NULL, NULL, @summary, @detail_json, @created_at)`,
    )
    .run({
      id,
      kind: KIND,
      severity: opts.severity ?? 'error',
      occurred_at: occurredAt,
      summary: `event write failed: ${originalKind}`,
      detail_json: detailJson,
      created_at: occurredAt,
    });
  return id;
}

function countKind(): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM runtime_events WHERE kind = ?').get(KIND) as { n: number }).n;
}

describe('cleanup-event-write-failed — groupEventWriteFailedRows', () => {
  it('groups rows sharing an hour bucket and originalKind, leaves singletons out of groups', () => {
    seedRow('session-db-unreadable', '2026-01-01T09:00:00.000Z');
    seedRow('session-db-unreadable', '2026-01-01T09:30:00.000Z');
    seedRow('session-db-unreadable', '2026-01-01T09:59:59.000Z');
    seedRow('runtime-events-harvest-failed', '2026-01-01T09:10:00.000Z');

    const { groups, singletons, skipped } = groupEventWriteFailedRows(getDb());
    expect(groups).toHaveLength(1);
    expect(groups[0]!.originalKind).toBe('session-db-unreadable');
    expect(groups[0]!.rows).toHaveLength(3);
    expect(singletons).toBe(1);
    expect(skipped).toHaveLength(0);
  });

  it('treats different hour buckets of the same signature as separate groups', () => {
    seedRow('session-db-unreadable', '2026-01-01T09:00:00.000Z');
    seedRow('session-db-unreadable', '2026-01-01T09:30:00.000Z');
    seedRow('session-db-unreadable', '2026-01-01T10:05:00.000Z');
    seedRow('session-db-unreadable', '2026-01-01T10:40:00.000Z');

    const { groups } = groupEventWriteFailedRows(getDb());
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => g.bucket).sort()).toEqual(['2026-01-01T09:00:00.000Z', '2026-01-01T10:00:00.000Z']);
  });

  it('skips rows with unparseable or missing originalKind instead of grouping them', () => {
    seedRow('ignored', '2026-01-01T09:00:00.000Z', { detailJson: 'not json' });
    seedRow('ignored', '2026-01-01T09:05:00.000Z', {
      detailJson: JSON.stringify({ kind: KIND, error: 'no originalKind field' }),
    });

    const { groups, skipped } = groupEventWriteFailedRows(getDb());
    expect(groups).toHaveLength(0);
    expect(skipped).toHaveLength(2);
  });
});

describe('cleanup-event-write-failed — applyEventWriteFailedCleanup', () => {
  it('collapses a multi-row group into one summary row and deletes the raw rows', () => {
    seedRow('session-db-unreadable', '2026-01-01T09:00:00.000Z', { error: 'first', severity: 'warn' });
    seedRow('session-db-unreadable', '2026-01-01T09:30:00.000Z', { error: 'second', severity: 'error' });
    seedRow('session-db-unreadable', '2026-01-01T09:45:00.000Z', { error: 'third', severity: 'warn' });

    expect(countKind()).toBe(3);
    const { groups } = groupEventWriteFailedRows(getDb());
    const deleted = applyEventWriteFailedCleanup(getDb(), groups);

    expect(deleted).toBe(3);
    expect(countKind()).toBe(1);

    const remaining = getDb().prepare('SELECT * FROM runtime_events WHERE kind = ?').get(KIND) as {
      severity: string;
      occurred_at: string;
      detail_json: string;
    };
    expect(remaining.severity).toBe('error');
    expect(remaining.occurred_at).toBe('2026-01-01T09:45:00.000Z');
    expect(JSON.parse(remaining.detail_json)).toMatchObject({
      originalKind: 'session-db-unreadable',
      aggregated: true,
      count: 3,
      windowStart: '2026-01-01T09:00:00.000Z',
      windowEnd: '2026-01-01T09:45:00.000Z',
      error: 'third',
    });
  });

  it('never touches singleton groups or rows skipped for unparseable originalKind', () => {
    const singletonId = seedRow('overflow-drop', '2026-01-01T09:00:00.000Z');
    const skippedId = seedRow('ignored', '2026-01-01T09:00:00.000Z', { detailJson: 'not json' });

    const { groups } = groupEventWriteFailedRows(getDb());
    expect(groups).toHaveLength(0);
    applyEventWriteFailedCleanup(getDb(), groups);

    expect(countKind()).toBe(2);
    const ids = (getDb().prepare('SELECT id FROM runtime_events WHERE kind = ?').all(KIND) as { id: string }[]).map(
      (r) => r.id,
    );
    expect(ids.sort()).toEqual([singletonId, skippedId].sort());
  });

  it('is idempotent — running the collapse twice does not change the row count further', () => {
    seedRow('session-db-unreadable', '2026-01-01T09:00:00.000Z');
    seedRow('session-db-unreadable', '2026-01-01T09:30:00.000Z');

    const first = groupEventWriteFailedRows(getDb());
    applyEventWriteFailedCleanup(getDb(), first.groups);
    expect(countKind()).toBe(1);

    const second = groupEventWriteFailedRows(getDb());
    expect(second.groups).toHaveLength(0);
    applyEventWriteFailedCleanup(getDb(), second.groups);
    expect(countKind()).toBe(1);
  });
});
