import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb, runMigrations } from '../index.js';
import { migration095CreateReviewRuns } from './095-review-runs.js';

beforeEach(() => {
  initTestDb();
  runMigrations(getDb());
  insertParents();
});

afterEach(() => closeDb());

function insertParents(): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO agent_groups (id, name, folder, created_at)
     VALUES ('agent-1', 'Agent One', 'agent-one', '2026-08-19T00:00:00.000Z')`,
  ).run();
  db.prepare(
    `INSERT INTO sessions (id, agent_group_id, created_at)
     VALUES ('session-1', 'agent-1', '2026-08-19T00:00:00.000Z')`,
  ).run();
}

function insertRun(id = 'run-1', reportMessageId: string | null = null): void {
  getDb()
    .prepare(
      `INSERT INTO review_runs
         (id, agent_group_id, session_id, source, snapshot_seq, status,
          report_message_id, created_at, updated_at)
       VALUES (?, 'agent-1', 'session-1', 'sweep', 8, 'dispatched', ?, ?, ?)`,
    )
    .run(id, reportMessageId, '2026-08-19T00:00:00.000Z', '2026-08-19T00:00:00.000Z');
}

describe('migration 095: review runs', () => {
  it('creates the authoritative run, change and effect tables', () => {
    const tableNames = (
      getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name);
    expect(tableNames).toEqual(expect.arrayContaining(['review_runs', 'review_changes', 'review_effects']));

    const runColumns = getDb().prepare('PRAGMA table_info(review_runs)').all() as Array<{ name: string }>;
    expect(runColumns.map((column) => column.name)).toEqual(
      expect.arrayContaining([
        'id',
        'agent_group_id',
        'session_id',
        'source',
        'snapshot_seq',
        'status',
        'report_message_id',
        'completed_at',
      ]),
    );
  });

  it('enforces lifecycle enums, report idempotency keys and non-negative counters', () => {
    insertRun('run-1', 'report-1');
    expect(() => insertRun('run-2', 'report-1')).toThrow(/UNIQUE constraint failed/);
    expect(() =>
      getDb()
        .prepare(
          `INSERT INTO review_runs
             (id, agent_group_id, session_id, source, snapshot_seq, status,
              requested_count, created_at, updated_at)
           VALUES ('bad', 'agent-1', 'session-1', 'timer', 0, 'lost', -1, ?, ?)`,
        )
        .run('2026-08-19T00:00:00.000Z', '2026-08-19T00:00:00.000Z'),
    ).toThrow(/CHECK constraint failed/);
  });

  it('cascades run deletion to its changes and effects', () => {
    insertRun();
    const db = getDb();
    db.prepare(
      `INSERT INTO review_changes
         (id, run_id, ordinal, target, action, state, created_at, updated_at)
       VALUES ('change-1', 'run-1', 0, 'CLAUDE.local.md', 'update', 'proposed', ?, ?)`,
    ).run('2026-08-19T00:00:00.000Z', '2026-08-19T00:00:00.000Z');
    db.prepare(
      `INSERT INTO review_effects
         (id, run_id, change_id, kind, status, created_at, updated_at)
       VALUES ('effect-1', 'run-1', 'change-1', 'verification', 'pending', ?, ?)`,
    ).run('2026-08-19T00:00:00.000Z', '2026-08-19T00:00:00.000Z');

    db.prepare('DELETE FROM review_runs WHERE id = ?').run('run-1');
    expect(db.prepare('SELECT COUNT(*) AS count FROM review_changes').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM review_effects').get()).toEqual({ count: 0 });
  });

  it('cascades session deletion through its runs, changes and effects', () => {
    insertRun();
    const db = getDb();
    db.prepare(
      `INSERT INTO review_changes
         (id, run_id, ordinal, target, action, state, created_at, updated_at)
       VALUES ('change-1', 'run-1', 0, 'CLAUDE.local.md', 'update', 'proposed', ?, ?)`,
    ).run('2026-08-19T00:00:00.000Z', '2026-08-19T00:00:00.000Z');
    db.prepare(
      `INSERT INTO review_effects
         (id, run_id, change_id, kind, status, created_at, updated_at)
       VALUES ('effect-1', 'run-1', 'change-1', 'verification', 'pending', ?, ?)`,
    ).run('2026-08-19T00:00:00.000Z', '2026-08-19T00:00:00.000Z');

    db.prepare('DELETE FROM sessions WHERE id = ?').run('session-1');
    expect(db.prepare('SELECT COUNT(*) AS count FROM review_runs').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM review_changes').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM review_effects').get()).toEqual({ count: 0 });
  });

  it('cascades change deletion to change-scoped effects', () => {
    insertRun();
    const db = getDb();
    db.prepare(
      `INSERT INTO review_changes
         (id, run_id, ordinal, target, action, state, created_at, updated_at)
       VALUES ('change-1', 'run-1', 0, 'CLAUDE.local.md', 'update', 'proposed', ?, ?)`,
    ).run('2026-08-19T00:00:00.000Z', '2026-08-19T00:00:00.000Z');
    db.prepare(
      `INSERT INTO review_effects
         (id, run_id, change_id, kind, status, created_at, updated_at)
       VALUES ('effect-1', 'run-1', 'change-1', 'verification', 'pending', ?, ?)`,
    ).run('2026-08-19T00:00:00.000Z', '2026-08-19T00:00:00.000Z');

    db.prepare('DELETE FROM review_changes WHERE id = ?').run('change-1');
    expect(db.prepare('SELECT COUNT(*) AS count FROM review_effects').get()).toEqual({ count: 0 });
  });

  it('deduplicates both change-scoped and run-scoped effects', () => {
    insertRun();
    const db = getDb();
    db.prepare(
      `INSERT INTO review_changes
         (id, run_id, ordinal, target, action, state, created_at, updated_at)
       VALUES ('change-1', 'run-1', 0, 'CLAUDE.local.md', 'update', 'proposed', ?, ?)`,
    ).run('2026-08-19T00:00:00.000Z', '2026-08-19T00:00:00.000Z');
    const insertEffect = db.prepare(
      `INSERT INTO review_effects
         (id, run_id, change_id, kind, status, created_at, updated_at)
       VALUES (?, 'run-1', ?, ?, 'pending', ?, ?)`,
    );
    insertEffect.run('effect-change-1', 'change-1', 'approval', '2026-08-19', '2026-08-19');
    expect(() => insertEffect.run('effect-change-2', 'change-1', 'approval', '2026-08-19', '2026-08-19')).toThrow(
      /UNIQUE constraint failed/,
    );

    insertEffect.run('effect-run-1', null, 'notification', '2026-08-19', '2026-08-19');
    expect(() => insertEffect.run('effect-run-2', null, 'notification', '2026-08-19', '2026-08-19')).toThrow(
      /UNIQUE constraint failed/,
    );
  });

  it('is idempotent when its migration body is invoked twice', () => {
    migration095CreateReviewRuns.up(getDb());
    migration095CreateReviewRuns.up(getDb());
    expect(getDb().prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name = 'review_runs'").get()).toEqual({
      count: 1,
    });
  });
});
