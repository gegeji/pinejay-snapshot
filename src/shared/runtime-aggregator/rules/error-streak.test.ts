import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { errorStreakRule } from './error-streak.js';
import { makeEventsDb } from './test-support.js';

function insertOutcome(
  db: Database.Database,
  args: { id: string; seriesId: string; taskId: string; occurredAt: string; agentGroupId?: string },
): void {
  db.prepare(
    `
    INSERT INTO runtime_events (id, kind, severity, occurred_at, agent_group_id, task_id, summary, detail_json)
    VALUES (?, 'task.outcome', 'info', ?, ?, ?, 'task ok', ?)
  `,
  ).run(
    args.id,
    args.occurredAt,
    args.agentGroupId ?? null,
    args.taskId,
    JSON.stringify({ kind: 'task.outcome', seriesId: args.seriesId, empty: false }),
  );
}

function markArchived(db: Database.Database, agentGroupId: string): void {
  db.prepare('INSERT INTO agent_groups (id, archived_at) VALUES (?, ?)').run(agentGroupId, '2026-05-01T00:00:00Z');
}

function insertError(db: Database.Database, args: { id: string; taskId: string; occurredAt: string }): void {
  db.prepare(
    `
    INSERT INTO runtime_events (id, kind, severity, occurred_at, task_id, summary, detail_json)
    VALUES (?, 'container.exited', 'error', ?, ?, 'crashed', '{}')
  `,
  ).run(args.id, args.occurredAt, args.taskId);
}

describe('error-streak rule', () => {
  it.each(['failed', 'completed', 'cancelled', 'unknown'])(
    'uses the terminal %s status instead of an earlier error',
    (status) => {
      const db = makeEventsDb();
      for (let n = 1; n <= 3; n++) {
        insertOutcome(db, {
          id: `outcome-${n}`,
          seriesId: 'terminal-series',
          taskId: `task-${n}`,
          occurredAt: `2026-05-1${n}T02:00:00Z`,
        });
        db.prepare(`UPDATE runtime_events SET detail_json=json_set(detail_json, '$.outcomeStatus', ?) WHERE id=?`).run(
          status,
          `outcome-${n}`,
        );
        insertError(db, { id: `crash-${n}`, taskId: `task-${n}`, occurredAt: `2026-05-1${n}T01:55:00Z` });
      }
      expect(errorStreakRule.detect(db, new Date('2026-05-13T02:30:00Z'))).toHaveLength(status === 'failed' ? 1 : 0);
    },
  );
  it('does not count recoverable tool validation errors as terminal task failures', () => {
    const db = makeEventsDb();
    for (let n = 1; n <= 3; n++) {
      insertOutcome(db, {
        id: `ok-${n}`,
        seriesId: 'test-series',
        taskId: `task-${n}`,
        occurredAt: `2026-05-1${n}T02:00:00Z`,
      });
      db.prepare(
        `INSERT INTO runtime_events (id, kind, severity, occurred_at, task_id, summary, detail_json) VALUES (?, 'agent.mcp-tool-error', 'error', ?, ?, 'validation rejected', '{}')`,
      ).run(`tool-${n}`, `2026-05-1${n}T01:55:00Z`, `task-${n}`);
    }
    expect(errorStreakRule.detect(db, new Date('2026-05-13T02:30:00Z'))).toEqual([]);
  });
  it('emits when last 3 tasks in a series each had an associated error event', () => {
    const db = makeEventsDb();
    const series = 'intelligence-nightly';

    insertOutcome(db, { id: 'o1', seriesId: series, taskId: 't1', occurredAt: '2026-05-15T02:00:00Z' });
    insertError(db, { id: 'err1', taskId: 't1', occurredAt: '2026-05-15T01:55:00Z' });
    insertOutcome(db, { id: 'o2', seriesId: series, taskId: 't2', occurredAt: '2026-05-16T02:00:00Z' });
    insertError(db, { id: 'err2', taskId: 't2', occurredAt: '2026-05-16T01:55:00Z' });
    insertOutcome(db, { id: 'o3', seriesId: series, taskId: 't3', occurredAt: '2026-05-17T02:00:00Z' });
    insertError(db, { id: 'err3', taskId: 't3', occurredAt: '2026-05-17T01:55:00Z' });

    const candidates = errorStreakRule.detect(db, new Date('2026-05-17T02:30:00Z'));
    expect(candidates).toHaveLength(1);
    expect(candidates[0].detail).toMatchObject({
      kind: 'aggregator.error-streak',
      seriesId: series,
      streakN: 3,
    });
    expect(candidates[0].severity).toBe('error');
    expect(candidates[0].dedupeKey).toBe(`error-streak:${series}`);
  });

  it('does not emit when one of last 3 tasks has no associated error', () => {
    const db = makeEventsDb();
    const series = 'talk-weekly';
    insertOutcome(db, { id: 'o1', seriesId: series, taskId: 't1', occurredAt: '2026-05-10T09:00:00Z' });
    insertError(db, { id: 'err1', taskId: 't1', occurredAt: '2026-05-10T08:55:00Z' });
    insertOutcome(db, { id: 'o2', seriesId: series, taskId: 't2', occurredAt: '2026-05-11T09:00:00Z' });
    insertOutcome(db, { id: 'o3', seriesId: series, taskId: 't3', occurredAt: '2026-05-12T09:00:00Z' });
    insertError(db, { id: 'err3', taskId: 't3', occurredAt: '2026-05-12T08:55:00Z' });

    expect(errorStreakRule.detect(db, new Date('2026-05-12T10:00:00Z'))).toEqual([]);
  });

  it('does not emit for a series whose agent group is archived (an archived group must not produce silent-streak/error-streak alerts)', () => {
    const db = makeEventsDb();
    const series = 'archived-group-nightly';
    markArchived(db, 'retired_group');
    insertOutcome(db, {
      id: 'o1',
      seriesId: series,
      taskId: 't1',
      occurredAt: '2026-05-15T02:00:00Z',
      agentGroupId: 'retired_group',
    });
    insertError(db, { id: 'err1', taskId: 't1', occurredAt: '2026-05-15T01:55:00Z' });
    insertOutcome(db, {
      id: 'o2',
      seriesId: series,
      taskId: 't2',
      occurredAt: '2026-05-16T02:00:00Z',
      agentGroupId: 'retired_group',
    });
    insertError(db, { id: 'err2', taskId: 't2', occurredAt: '2026-05-16T01:55:00Z' });
    insertOutcome(db, {
      id: 'o3',
      seriesId: series,
      taskId: 't3',
      occurredAt: '2026-05-17T02:00:00Z',
      agentGroupId: 'retired_group',
    });
    insertError(db, { id: 'err3', taskId: 't3', occurredAt: '2026-05-17T01:55:00Z' });

    expect(errorStreakRule.detect(db, new Date('2026-05-17T02:30:00Z'))).toEqual([]);
  });
});
