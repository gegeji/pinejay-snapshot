import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb } from './connection.js';
import {
  _testOnly_resetEventWriteFailureWindows,
  getRuntimeEvents,
  getRuntimeEventsForCausation,
  harvestRuntimeEventsPendingDir,
  hostRuntimeEventsPendingDir,
  pruneRuntimeEvents,
  queueRuntimeEventFile,
  recordRuntimeEvent,
} from './runtime-events.js';
import { ALL_KINDS } from '../contracts/shared/runtime-event-kinds.js';
import { initMigratedTestDb } from './__tests__/migrated-test-db.js';

beforeEach(() => {
  initMigratedTestDb();
  _testOnly_resetEventWriteFailureWindows();
});

afterEach(() => {
  closeDb();
});

describe('runtime events — recordRuntimeEvent', () => {
  it('writes an event with generated evt-prefixed id and returns it', () => {
    const id = recordRuntimeEvent({
      severity: 'error',
      summary: 'test mount denied',
      agentGroupId: 'chronicle',
      detail: {
        kind: 'security.mount-denied',
        requestedPath: '/etc/passwd',
        containerPath: '/workspace/etc/passwd',
        reason: 'outside allowlist',
      },
    });
    expect(id).toMatch(/^evt-\d+-[a-z0-9]+$/);

    const rows = getRuntimeEvents({ limit: 10 });
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(id);
    expect(rows[0].kind).toBe('security.mount-denied');
    expect(rows[0].severity).toBe('error');
    expect(rows[0].agent_group_id).toBe('chronicle');
    expect(JSON.parse(rows[0].detail_json)).toMatchObject({
      kind: 'security.mount-denied',
      requestedPath: '/etc/passwd',
    });
  });

  it('clamps summary > 500 chars and marks truncation', () => {
    const longSummary = 'x'.repeat(800);
    const id = recordRuntimeEvent({
      severity: 'info',
      summary: longSummary,
      detail: { kind: 'container.spawned', incarnationId: 'i', image: 'foo', argsHead: '', mountCount: 0 },
    });
    const row = getRuntimeEvents().find((r) => r.id === id);
    expect(row).toBeDefined();
    expect(row!.summary.length).toBeLessThanOrEqual(500 + '[truncated]'.length);
    expect(row!.summary.endsWith('[truncated]')).toBe(true);
  });

  it('persists occurredAt override and treats it as event time', () => {
    const past = '2026-01-01T00:00:00.000Z';
    recordRuntimeEvent({
      severity: 'info',
      summary: 'past event',
      occurredAt: past,
      detail: { kind: 'container.spawned', incarnationId: 'i', image: 'a', argsHead: '', mountCount: 0 },
    });
    const rows = getRuntimeEvents();
    expect(rows[0].occurred_at).toBe(past);
  });

  it('allows all entity-chain fields to be null', () => {
    recordRuntimeEvent({
      severity: 'warn',
      summary: 'orphan event',
      detail: { kind: 'observability.snapshot-parse-error', source: 'inbound', error: 'x' },
    });
    const rows = getRuntimeEvents();
    expect(rows[0].agent_group_id).toBeNull();
    expect(rows[0].session_id).toBeNull();
    expect(rows[0].task_id).toBeNull();
  });

  it('CHECK constraint rejects invalid severity at DB layer', () => {
    expect(() =>
      getDb()
        .prepare(
          `INSERT INTO runtime_events (id, kind, severity, occurred_at, summary, detail_json, created_at)
           VALUES ('evt-bad', 'k', 'bogus', '2026-01-01T00:00:00Z', 's', '{}', '2026-01-01T00:00:00Z')`,
        )
        .run(),
    ).toThrow();
  });

  it('all kinds round-trip without serialize error', () => {
    for (const kind of ALL_KINDS) {
      const detail = { kind } as Parameters<typeof recordRuntimeEvent>[0]['detail'];
      const id = recordRuntimeEvent({ severity: 'info', summary: `test ${kind}`, detail });
      expect(id).toMatch(/^evt-/);
    }
    const rows = getRuntimeEvents({ limit: ALL_KINDS.length + 5 });
    expect(rows.length).toBe(ALL_KINDS.length);
  });
});

describe('runtime events — getRuntimeEvents query', () => {
  beforeEach(() => {
    recordRuntimeEvent({
      severity: 'error',
      summary: 'container killed',
      sessionId: 'sess-a',
      agentGroupId: 'chronicle',
      detail: { kind: 'container.killed', reason: 'absolute-ceiling', ageMs: 600000, incarnationId: 'i1' },
    });
    recordRuntimeEvent({
      severity: 'warn',
      summary: 'mount denied',
      agentGroupId: 'feed_intel',
      detail: { kind: 'security.mount-denied', requestedPath: '/x', containerPath: '/y', reason: 'r' },
    });
    recordRuntimeEvent({
      severity: 'info',
      summary: 'container spawned',
      sessionId: 'sess-b',
      agentGroupId: 'chronicle',
      detail: { kind: 'container.spawned', incarnationId: 'i2', image: 'foo', argsHead: '', mountCount: 0 },
    });
  });

  it('filters by severity list', () => {
    const rows = getRuntimeEvents({ severities: ['error', 'warn'] });
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.severity !== 'info')).toBe(true);
  });

  it('filters by sessionId', () => {
    const rows = getRuntimeEvents({ sessionId: 'sess-a' });
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('container.killed');
  });

  it('filters by agentGroupId', () => {
    const rows = getRuntimeEvents({ agentGroupId: 'chronicle' });
    expect(rows).toHaveLength(2);
  });

  it('filters by exact kind list', () => {
    const rows = getRuntimeEvents({ kinds: ['security.mount-denied'] });
    expect(rows).toHaveLength(1);
  });

  it('filters by kind prefix wildcard', () => {
    const rows = getRuntimeEvents({ kinds: ['container.*'] });
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.kind.startsWith('container.'))).toBe(true);
  });

  it('clamps limit to QUERY_MAX_LIMIT', () => {
    const rows = getRuntimeEvents({ limit: 5000 });
    expect(rows.length).toBeLessThanOrEqual(1000);
  });

  it('orders by occurred_at DESC', () => {
    const rows = getRuntimeEvents();
    const times = rows.map((r) => r.occurred_at);
    const sorted = [...times].sort().reverse();
    expect(times).toEqual(sorted);
  });
});

describe('runtime events — beforeOccurredAt pagination', () => {
  it('recovers every row sharing the cursor boundary timestamp instead of dropping them', () => {
    const tie = '2026-07-19T11:04:44.584Z';
    const older = '2026-07-19T11:04:00.000Z';
    const tie1 = recordRuntimeEvent({
      severity: 'info',
      summary: 'tie 1',
      occurredAt: tie,
      detail: { kind: 'container.exited', code: 0, durationMs: 1000, reason: 'completed', incarnationId: 'i1' },
    });
    const tie2 = recordRuntimeEvent({
      severity: 'info',
      summary: 'tie 2',
      occurredAt: tie,
      detail: { kind: 'container.exited', code: 0, durationMs: 1000, reason: 'completed', incarnationId: 'i2' },
    });
    const olderId = recordRuntimeEvent({
      severity: 'info',
      summary: 'older',
      occurredAt: older,
      detail: { kind: 'container.exited', code: 0, durationMs: 1000, reason: 'completed', incarnationId: 'i3' },
    });

    const page = getRuntimeEvents({ beforeOccurredAt: tie });
    const ids = page.map((r) => r.id);
    expect(ids).toContain(tie1);
    expect(ids).toContain(tie2);
    expect(ids).toContain(olderId);
  });

  it('still advances when one same-timestamp burst fills an entire page', () => {
    const burst = '2026-07-19T11:04:44.584Z';
    const older = '2026-07-19T11:03:00.000Z';
    const detail = {
      kind: 'container.exited' as const,
      code: 0,
      durationMs: 1000,
      reason: 'completed' as const,
      incarnationId: 'i',
    };
    for (let i = 0; i < 3; i++) {
      recordRuntimeEvent({ severity: 'info', summary: `burst ${i}`, occurredAt: burst, detail });
    }
    const olderId = recordRuntimeEvent({ severity: 'info', summary: 'older', occurredAt: older, detail });

    const page1 = getRuntimeEvents({ limit: 2 });
    expect(page1.map((r) => r.occurred_at)).toEqual([burst, burst]);

    const cursor = page1[page1.length - 1].occurred_at;
    const page2 = getRuntimeEvents({ limit: 2, beforeOccurredAt: cursor });

    expect(page2.map((r) => r.id)).not.toEqual(page1.map((r) => r.id));
    expect(page2.map((r) => r.id)).toContain(olderId);
    expect(page2[page2.length - 1].occurred_at < cursor).toBe(true);
  });

  it('loses no row from a page-filling burst when the cursor carries the id', () => {
    const burst = '2026-07-19T11:04:44.584Z';
    const older = '2026-07-19T11:03:00.000Z';
    const detail = {
      kind: 'container.exited' as const,
      code: 0,
      durationMs: 1000,
      reason: 'completed' as const,
      incarnationId: 'i',
    };
    const burstIds = [0, 1, 2].map((i) =>
      recordRuntimeEvent({ severity: 'info', summary: `burst ${i}`, occurredAt: burst, detail }),
    );
    const olderId = recordRuntimeEvent({ severity: 'info', summary: 'older', occurredAt: older, detail });

    const seen: string[] = [];
    let cursor: { occurredAt: string; id: string } | null = null;
    for (let page = 0; page < 5; page++) {
      const rows = getRuntimeEvents({
        limit: 2,
        ...(cursor ? { beforeOccurredAt: cursor.occurredAt, beforeId: cursor.id } : {}),
      });
      if (rows.length === 0) break;
      seen.push(...rows.map((r) => r.id));
      const last = rows[rows.length - 1];
      cursor = { occurredAt: last.occurred_at, id: last.id };
      if (rows.length < 2) break;
    }

    expect(seen).toHaveLength(4);
    expect(new Set(seen).size).toBe(4);
    for (const id of [...burstIds, olderId]) expect(seen).toContain(id);
  });

  it('excludes the cursor row itself rather than re-serving it', () => {
    const at = '2026-07-19T11:04:44.584Z';
    const detail = {
      kind: 'container.exited' as const,
      code: 0,
      durationMs: 1000,
      reason: 'completed' as const,
      incarnationId: 'i',
    };
    const first = recordRuntimeEvent({ severity: 'info', summary: 'a', occurredAt: at, detail });
    const second = recordRuntimeEvent({ severity: 'info', summary: 'b', occurredAt: at, detail });

    const page1 = getRuntimeEvents({ limit: 1 });
    const cursorRow = page1[0];
    const page2 = getRuntimeEvents({ limit: 5, beforeOccurredAt: cursorRow.occurred_at, beforeId: cursorRow.id });

    expect(page2.map((r) => r.id)).not.toContain(cursorRow.id);
    expect([first, second].filter((id) => id !== cursorRow.id).every((id) => page2.some((r) => r.id === id))).toBe(
      true,
    );
  });
});

describe('runtime events — causation chain', () => {
  it('walks causation chain up to maxDepth', () => {
    const a = recordRuntimeEvent({
      severity: 'info',
      summary: 'root',
      detail: { kind: 'container.spawned', incarnationId: 'i', image: 'a', argsHead: '', mountCount: 0 },
    });
    const b = recordRuntimeEvent({
      severity: 'warn',
      summary: 'mid',
      causationId: a,
      detail: { kind: 'container.heartbeat-stale', lastSeenAt: '2026-01-01T00:00:00Z', staleForMs: 10, thresholdMs: 5 },
    });
    recordRuntimeEvent({
      severity: 'error',
      summary: 'leaf',
      causationId: b,
      detail: { kind: 'container.killed', reason: 'absolute-ceiling', ageMs: 10, incarnationId: 'i' },
    });
    const chain = getRuntimeEventsForCausation(b);
    expect(chain.map((r) => r.id)).toEqual([b, a]);
  });

  it('breaks on cycle without infinite loop', () => {
    const id = recordRuntimeEvent({
      severity: 'info',
      summary: 'cycle',
      detail: { kind: 'container.spawned', incarnationId: 'i', image: 'a', argsHead: '', mountCount: 0 },
    });
    getDb().prepare('UPDATE runtime_events SET causation_id = ? WHERE id = ?').run(id, id);
    const chain = getRuntimeEventsForCausation(id);
    expect(chain).toHaveLength(1);
  });
});

describe('runtime events — prune', () => {
  it('deletes only rows with occurred_at < cutoff', () => {
    recordRuntimeEvent({
      severity: 'info',
      summary: 'old',
      occurredAt: '2025-01-01T00:00:00.000Z',
      detail: { kind: 'container.spawned', incarnationId: 'i', image: 'a', argsHead: '', mountCount: 0 },
    });
    recordRuntimeEvent({
      severity: 'info',
      summary: 'new',
      occurredAt: '2026-06-01T00:00:00.000Z',
      detail: { kind: 'container.spawned', incarnationId: 'i', image: 'b', argsHead: '', mountCount: 0 },
    });
    const deleted = pruneRuntimeEvents(new Date('2026-05-01T00:00:00.000Z'));
    expect(deleted).toBe(1);
    const rows = getRuntimeEvents();
    expect(rows).toHaveLength(1);
    expect(rows[0].summary).toBe('new');
  });
});

describe('runtime events — harvestRuntimeEventsPendingDir', () => {
  let pendingDir: string;

  beforeEach(() => {
    pendingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-events-'));
  });

  afterEach(() => {
    fs.rmSync(pendingDir, { recursive: true, force: true });
  });

  function seedPending(
    id: string,
    occurredAt: string,
    filename = `${occurredAt.replace(/[:.]/g, '-')}-${id}.json`,
  ): void {
    fs.writeFileSync(
      path.join(pendingDir, filename),
      `${JSON.stringify({
        id,
        kind: 'container.spawned',
        severity: 'info',
        occurred_at: occurredAt,
        agent_group_id: null,
        session_id: 'sess-c',
        task_id: null,
        causation_id: null,
        summary: 's',
        detail_json: '{}',
        created_at: occurredAt,
      })}\n`,
    );
  }

  it('moves all pending rows into central table and deletes pending', () => {
    seedPending('evt-pend-1', '2026-06-01T00:00:00Z');
    seedPending('evt-pend-2', '2026-06-01T00:00:01Z');

    const result = harvestRuntimeEventsPendingDir(pendingDir);
    expect(result).toEqual({ harvested: 2, deleted: 2, skippedDuplicate: 0, quarantined: 0 });

    const central = getRuntimeEvents({ limit: 10 });
    expect(central).toHaveLength(2);
    expect(fs.readdirSync(pendingDir)).toEqual([]);
  });

  it('idempotent on duplicate central ids (replay safe)', () => {
    seedPending('evt-pend-dup', '2026-06-01T00:00:00Z');
    harvestRuntimeEventsPendingDir(pendingDir);
    seedPending('evt-pend-dup', '2026-06-01T00:00:00Z');
    const result = harvestRuntimeEventsPendingDir(pendingDir);
    expect(result.skippedDuplicate).toBe(1);
    expect(result.deleted).toBe(1);
    const central = getRuntimeEvents();
    expect(central).toHaveLength(1);
  });

  it('ignores in-progress tmp files and quarantines malformed files once', () => {
    seedPending('evt-good', '2026-06-01T00:00:00Z');
    fs.writeFileSync(path.join(pendingDir, 'evt-still-writing.tmp'), '{');
    fs.writeFileSync(path.join(pendingDir, 'evt-bad.json'), '{');

    const result = harvestRuntimeEventsPendingDir(pendingDir);
    expect(result).toEqual({ harvested: 1, deleted: 1, skippedDuplicate: 0, quarantined: 1 });
    expect(fs.readdirSync(pendingDir).sort()).toEqual(['evt-bad.json.bad', 'evt-still-writing.tmp']);
  });

  it('returns empty result when pending dir does not exist (old session)', () => {
    const result = harvestRuntimeEventsPendingDir(path.join(pendingDir, 'missing'));
    expect(result).toEqual({ harvested: 0, deleted: 0, skippedDuplicate: 0, quarantined: 0 });
  });

  it('quarantines a shape-valid file that omits a nullable insert column instead of throwing out of the harvest', () => {
    seedPending('evt-good', '2026-06-01T00:00:00Z');
    const { task_id: _omit, ...missingTaskId } = {
      id: 'evt-missing-task-id',
      kind: 'container.spawned',
      severity: 'info',
      occurred_at: '2026-06-01T00:00:02Z',
      agent_group_id: null,
      session_id: 'sess-c',
      task_id: null,
      causation_id: null,
      summary: 's',
      detail_json: '{}',
      created_at: '2026-06-01T00:00:02Z',
    };
    fs.writeFileSync(path.join(pendingDir, 'evt-missing-task-id.json'), `${JSON.stringify(missingTaskId)}\n`);

    const result = harvestRuntimeEventsPendingDir(pendingDir);
    expect(result).toEqual({ harvested: 1, deleted: 1, skippedDuplicate: 0, quarantined: 1 });
    expect(fs.readdirSync(pendingDir)).toEqual(['evt-missing-task-id.json.bad']);
    expect(getRuntimeEvents({ limit: 10 }).map((e) => e.id)).toEqual(['evt-good']);
  });

  it('quarantines a shape-valid file where a nullable insert column has a non-string, non-null value', () => {
    seedPending('evt-good-2', '2026-06-01T00:00:00Z');
    fs.writeFileSync(
      path.join(pendingDir, 'evt-bad-shape.json'),
      `${JSON.stringify({
        id: 'evt-bad-shape',
        kind: 'container.spawned',
        severity: 'info',
        occurred_at: '2026-06-01T00:00:03Z',
        agent_group_id: null,
        session_id: 'sess-c',
        task_id: {},
        causation_id: null,
        summary: 's',
        detail_json: '{}',
        created_at: '2026-06-01T00:00:03Z',
      })}\n`,
    );

    const result = harvestRuntimeEventsPendingDir(pendingDir);
    expect(result).toEqual({ harvested: 1, deleted: 1, skippedDuplicate: 0, quarantined: 1 });
    expect(fs.readdirSync(pendingDir)).toEqual(['evt-bad-shape.json.bad']);
  });
});

describe('runtime events — observability.event-write-failed hourly aggregation', () => {
  function emitFailure(originalKind: string, occurredAt: string, error = 'boom'): void {
    recordRuntimeEvent({
      severity: 'error',
      summary: `event write failed: ${originalKind}`,
      occurredAt,
      detail: { kind: 'observability.event-write-failed', originalKind, error },
    });
  }

  function detailOf(row: { detail_json: string }): Record<string, unknown> {
    return JSON.parse(row.detail_json) as Record<string, unknown>;
  }

  it('writes the first failure of a signature as a full sample row immediately', () => {
    emitFailure('session-db-unreadable', '2026-01-01T09:00:00.000Z', 'db locked');

    const rows = getRuntimeEvents({ kinds: ['observability.event-write-failed'] });
    expect(rows).toHaveLength(1);
    expect(rows[0].severity).toBe('error');
    const detail = detailOf(rows[0]);
    expect(detail).toMatchObject({ originalKind: 'session-db-unreadable', error: 'db locked' });
    expect(detail.aggregated).toBeUndefined();
  });

  it('suppresses further same-signature failures within the same UTC hour (count only, no row)', () => {
    emitFailure('session-db-unreadable', '2026-01-01T09:00:00.000Z');
    emitFailure('session-db-unreadable', '2026-01-01T09:15:00.000Z');
    emitFailure('session-db-unreadable', '2026-01-01T09:59:59.999Z');

    const rows = getRuntimeEvents({ kinds: ['observability.event-write-failed'] });
    expect(rows).toHaveLength(1);

    emitFailure('runtime-events-harvest-failed', '2026-01-01T09:30:00.000Z');
    const rowsAfter = getRuntimeEvents({ kinds: ['observability.event-write-failed'] });
    expect(rowsAfter).toHaveLength(2);
  });

  it('flushes one aggregate summary row for the previous hour when a new hour starts', () => {
    emitFailure('session-db-unreadable', '2026-01-01T09:00:00.000Z', 'first');
    emitFailure('session-db-unreadable', '2026-01-01T09:20:00.000Z', 'second');
    emitFailure('session-db-unreadable', '2026-01-01T09:40:00.000Z', 'third');
    emitFailure('session-db-unreadable', '2026-01-01T10:05:00.000Z', 'fourth');

    const rows = getRuntimeEvents({ kinds: ['observability.event-write-failed'] })
      .slice()
      .sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
    expect(rows).toHaveLength(3);

    const sample0900 = rows[0]!;
    expect(sample0900.occurred_at).toBe('2026-01-01T09:00:00.000Z');
    expect(detailOf(sample0900).aggregated).toBeUndefined();

    const summary = rows[1]!;
    expect(detailOf(summary)).toMatchObject({
      originalKind: 'session-db-unreadable',
      aggregated: true,
      count: 3,
      windowStart: '2026-01-01T09:00:00.000Z',
      windowEnd: '2026-01-01T09:40:00.000Z',
      error: 'third',
    });

    const sample1005 = rows[2]!;
    expect(sample1005.occurred_at).toBe('2026-01-01T10:05:00.000Z');
    expect(detailOf(sample1005)).toMatchObject({ originalKind: 'session-db-unreadable', error: 'fourth' });
    expect(detailOf(sample1005).aggregated).toBeUndefined();
  });

  it('never flushes a signature that had exactly one occurrence in its hour', () => {
    emitFailure('overflow-drop', '2026-01-01T09:00:00.000Z');
    emitFailure('overflow-drop', '2026-01-01T11:00:00.000Z');

    const rows = getRuntimeEvents({ kinds: ['observability.event-write-failed'] });
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => detailOf(r).aggregated === undefined)).toBe(true);
  });
});

describe('runtime events — host-level file queue', () => {
  it('queues an event written without the database and harvests it at the next start', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-host-events-'));
    try {
      const pendingDir = hostRuntimeEventsPendingDir(dataDir);
      const id = queueRuntimeEventFile(pendingDir, {
        severity: 'info',
        summary: 'cleared',
        detail: {
          kind: 'container.creation-record-cleared',
          containerName: 'nc-x',
          state: 'reserved',
          reservedAt: '2026-11-18T00:00:00.000Z',
        },
      });
      expect(fs.readdirSync(pendingDir).filter((name) => !name.endsWith('.json'))).toEqual([]);

      expect(harvestRuntimeEventsPendingDir(pendingDir)).toMatchObject({ harvested: 1, quarantined: 0 });
      const [row] = getRuntimeEvents({ kinds: ['container.creation-record-cleared'] });
      expect(row).toMatchObject({ id, severity: 'info', summary: 'cleared' });
      expect(JSON.parse(row!.detail_json)).toMatchObject({ containerName: 'nc-x', state: 'reserved' });
      expect(fs.readdirSync(pendingDir)).toEqual([]);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
