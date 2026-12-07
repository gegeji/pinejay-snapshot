import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { silentStreakRule } from './silent-streak.js';
import { makeEventsDb } from './test-support.js';

function insertOutcome(
  db: Database.Database,
  args: { id: string; seriesId: string; taskId: string; empty: boolean; occurredAt: string; agentGroupId?: string },
): void {
  db.prepare(
    `
    INSERT INTO runtime_events (id, kind, severity, occurred_at, agent_group_id, session_id, task_id, summary, detail_json)
    VALUES (?, 'task.outcome', ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(
    args.id,
    args.empty ? 'warn' : 'info',
    args.occurredAt,
    args.agentGroupId ?? 'chronicle_agent',
    'sess-1',
    args.taskId,
    args.empty ? 'empty outcome' : 'with artifacts',
    JSON.stringify({
      kind: 'task.outcome',
      seriesId: args.seriesId,
      artifacts: args.empty ? [] : [{ type: 'file_changed', target: '/foo', detail: 'x' }],
      empty: args.empty,
      durationMs: 1000,
    }),
  );
}

function markArchived(db: Database.Database, agentGroupId: string): void {
  db.prepare('INSERT INTO agent_groups (id, archived_at) VALUES (?, ?)').run(agentGroupId, '2026-05-01T00:00:00Z');
}

describe('silent-streak rule', () => {
  it('emits a candidate when last 3 outcomes for a series are all empty (within maxGap)', () => {
    const db = makeEventsDb();
    const series = 'chronicle-clarification-summary-daily';
    insertOutcome(db, { id: 'e1', seriesId: series, taskId: 't1', empty: true, occurredAt: '2026-05-15T13:30:00Z' });
    insertOutcome(db, { id: 'e2', seriesId: series, taskId: 't2', empty: true, occurredAt: '2026-05-16T13:30:00Z' });
    insertOutcome(db, { id: 'e3', seriesId: series, taskId: 't3', empty: true, occurredAt: '2026-05-17T13:30:00Z' });

    const candidates = silentStreakRule.detect(db, new Date('2026-05-17T13:31:00Z'));
    expect(candidates).toHaveLength(1);
    const c = candidates[0];
    expect(c.detail).toMatchObject({ kind: 'aggregator.silent-streak', seriesId: series, streakN: 3 });
    expect(c.dedupeKey).toBe(`silent-streak:${series}`);
    expect(c.severity).toBe('warn');
  });

  it('does not emit when one of the last 3 outcomes is non-empty', () => {
    const db = makeEventsDb();
    const series = 'intelligence-nightly';
    insertOutcome(db, { id: 'e1', seriesId: series, taskId: 't1', empty: true, occurredAt: '2026-05-15T02:00:00Z' });
    insertOutcome(db, { id: 'e2', seriesId: series, taskId: 't2', empty: false, occurredAt: '2026-05-16T02:00:00Z' });
    insertOutcome(db, { id: 'e3', seriesId: series, taskId: 't3', empty: true, occurredAt: '2026-05-17T02:00:00Z' });

    expect(silentStreakRule.detect(db, new Date('2026-05-17T02:01:00Z'))).toEqual([]);
  });

  it('does not emit when fewer than 3 outcomes exist for a series', () => {
    const db = makeEventsDb();
    insertOutcome(db, { id: 'e1', seriesId: 'rare', taskId: 't1', empty: true, occurredAt: '2026-05-17T00:00:00Z' });
    insertOutcome(db, { id: 'e2', seriesId: 'rare', taskId: 't2', empty: true, occurredAt: '2026-05-17T01:00:00Z' });

    expect(silentStreakRule.detect(db, new Date('2026-05-17T02:00:00Z'))).toEqual([]);
  });

  it('does not emit when last 3 have a gap larger than maxGap (defaults to 7 days)', () => {
    const db = makeEventsDb();
    const series = 'low-frequency';
    insertOutcome(db, { id: 'e1', seriesId: series, taskId: 't1', empty: true, occurredAt: '2026-01-01T00:00:00Z' });
    insertOutcome(db, { id: 'e2', seriesId: series, taskId: 't2', empty: true, occurredAt: '2026-03-01T00:00:00Z' });
    insertOutcome(db, { id: 'e3', seriesId: series, taskId: 't3', empty: true, occurredAt: '2026-05-17T00:00:00Z' });

    expect(silentStreakRule.detect(db, new Date('2026-05-17T01:00:00Z'))).toEqual([]);
  });

  it('handles multiple series independently — emits for each that satisfies', () => {
    const db = makeEventsDb();
    insertOutcome(db, { id: 'a1', seriesId: 'A', taskId: 'a1', empty: true, occurredAt: '2026-05-15T00:00:00Z' });
    insertOutcome(db, { id: 'a2', seriesId: 'A', taskId: 'a2', empty: true, occurredAt: '2026-05-16T00:00:00Z' });
    insertOutcome(db, { id: 'a3', seriesId: 'A', taskId: 'a3', empty: true, occurredAt: '2026-05-17T00:00:00Z' });
    insertOutcome(db, { id: 'b1', seriesId: 'B', taskId: 'b1', empty: false, occurredAt: '2026-05-15T00:00:00Z' });

    const candidates = silentStreakRule.detect(db, new Date('2026-05-17T01:00:00Z'));
    expect(candidates.map((c) => (c.detail as { seriesId: string }).seriesId)).toEqual(['A']);
  });

  it('does not emit for a series whose agent group is archived (an archived group must not produce silent-streak/error-streak alerts)', () => {
    const db = makeEventsDb();
    const series = 'archived-group-daily';
    markArchived(db, 'retired_group');
    insertOutcome(db, {
      id: 'r1',
      seriesId: series,
      taskId: 't1',
      empty: true,
      occurredAt: '2026-05-15T00:00:00Z',
      agentGroupId: 'retired_group',
    });
    insertOutcome(db, {
      id: 'r2',
      seriesId: series,
      taskId: 't2',
      empty: true,
      occurredAt: '2026-05-16T00:00:00Z',
      agentGroupId: 'retired_group',
    });
    insertOutcome(db, {
      id: 'r3',
      seriesId: series,
      taskId: 't3',
      empty: true,
      occurredAt: '2026-05-17T00:00:00Z',
      agentGroupId: 'retired_group',
    });

    expect(silentStreakRule.detect(db, new Date('2026-05-17T01:00:00Z'))).toEqual([]);
  });
});
