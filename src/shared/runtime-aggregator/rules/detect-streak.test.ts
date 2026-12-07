import type Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { detectStreak } from './detect-streak.js';
import { makeEventsDb } from './test-support.js';

function insertOutcome(
  db: Database.Database,
  args: { id: string; seriesId: string; taskId: string; empty: boolean; occurredAt: string; padding?: number },
): void {
  db.prepare(
    `
    INSERT INTO runtime_events (id, kind, severity, occurred_at, task_id, summary, detail_json)
    VALUES (?, 'task.outcome', 'info', ?, ?, 'outcome', ?)
  `,
  ).run(
    args.id,
    args.occurredAt,
    args.taskId,
    JSON.stringify({
      kind: 'task.outcome',
      seriesId: args.seriesId,
      empty: args.empty,
      artifacts: 'x'.repeat(args.padding ?? 0),
    }),
  );
}

const silentConfig = {
  kind: 'aggregator.silent-streak',
  severity: 'warn',
  label: 'silent',
  dedupeKeyPrefix: 'silent-streak',
  matches: (detail: { seriesId: string | null }) => (detail as { empty?: boolean }).empty === true,
} as const;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('detectStreak', () => {
  it('parses detail_json only for the newest N rows of each series', () => {
    const db = makeEventsDb();
    for (let i = 0; i < 6; i++) {
      insertOutcome(db, {
        id: `a${i}`,
        seriesId: 'A',
        taskId: `ta${i}`,
        empty: true,
        occurredAt: `2026-05-${10 + i}T00:00:00Z`,
        padding: 4096,
      });
      insertOutcome(db, {
        id: `b${i}`,
        seriesId: 'B',
        taskId: `tb${i}`,
        empty: false,
        occurredAt: `2026-05-${10 + i}T01:00:00Z`,
        padding: 4096,
      });
    }

    const parse = vi.spyOn(JSON, 'parse');
    const candidates = detectStreak(db, silentConfig, new Date('2026-05-16T00:00:00Z'));

    expect(parse.mock.calls.length).toBeLessThanOrEqual(6);
    expect(candidates.map((c) => (c.detail as { seriesId: string }).seriesId)).toEqual(['A']);
    expect(candidates[0].detail).toMatchObject({
      taskIds: ['ta5', 'ta4', 'ta3'],
      windowStartedAt: '2026-05-13T00:00:00Z',
      windowEndedAt: '2026-05-15T00:00:00Z',
    });
  });

  it('still ignores older non-matching rows once the newest N match', () => {
    const db = makeEventsDb();
    insertOutcome(db, { id: 'o0', seriesId: 'A', taskId: 't0', empty: false, occurredAt: '2026-05-10T00:00:00Z' });
    insertOutcome(db, { id: 'o1', seriesId: 'A', taskId: 't1', empty: true, occurredAt: '2026-05-11T00:00:00Z' });
    insertOutcome(db, { id: 'o2', seriesId: 'A', taskId: 't2', empty: true, occurredAt: '2026-05-12T00:00:00Z' });
    insertOutcome(db, { id: 'o3', seriesId: 'A', taskId: 't3', empty: true, occurredAt: '2026-05-13T00:00:00Z' });

    expect(detectStreak(db, silentConfig, new Date('2026-05-14T00:00:00Z'))).toHaveLength(1);
  });

  it('skips rows whose detail carries no series id', () => {
    const db = makeEventsDb();
    db.prepare(
      `INSERT INTO runtime_events (id, kind, severity, occurred_at, task_id, summary, detail_json)
       VALUES ('n1', 'task.outcome', 'info', '2026-05-13T00:00:00Z', 'tn', 'no series', '{"empty":true}')`,
    ).run();

    expect(detectStreak(db, silentConfig, new Date('2026-05-14T00:00:00Z'))).toEqual([]);
  });

  it('excludes a streak whose newest occurrence is older than the gap window, not just spans it (occurred_at cutoff regression)', () => {
    const db = makeEventsDb();
    insertOutcome(db, { id: 's1', seriesId: 'stale', taskId: 'ts1', empty: true, occurredAt: '2026-04-01T00:00:00Z' });
    insertOutcome(db, { id: 's2', seriesId: 'stale', taskId: 'ts2', empty: true, occurredAt: '2026-04-01T01:00:00Z' });
    insertOutcome(db, { id: 's3', seriesId: 'stale', taskId: 'ts3', empty: true, occurredAt: '2026-04-01T02:00:00Z' });

    expect(detectStreak(db, silentConfig, new Date('2026-05-01T00:00:00Z'))).toEqual([]);
  });

  it('stays fast on a large table where most rows are outside the cutoff window (performance regression)', () => {
    const db = makeEventsDb();
    const now = new Date('2026-07-01T00:00:00Z');
    const insert = db.prepare(
      `INSERT INTO runtime_events (id, kind, severity, occurred_at, task_id, summary, detail_json)
       VALUES (?, 'task.outcome', 'info', ?, ?, 'outcome', ?)`,
    );
    const rowCount = 50_000;
    const artifactPadding = 'x'.repeat(2048);
    const insertMany = db.transaction(() => {
      for (let i = 0; i < rowCount; i += 1) {
        const occurredAt = new Date(now.getTime() - i * 15 * 60 * 1000).toISOString();
        insert.run(
          `perf-${i}`,
          occurredAt,
          `perf-task-${i}`,
          JSON.stringify({ kind: 'task.outcome', seriesId: `perf-series-${i % 500}`, empty: true, artifactPadding }),
        );
      }
    });
    insertMany();

    const start = Date.now();
    detectStreak(db, silentConfig, now);
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(50);
  });
});
