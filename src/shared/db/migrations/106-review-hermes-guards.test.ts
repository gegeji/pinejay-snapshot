import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb, runMigrations } from '../index.js';
import { migration106RetireVerificationEffectsAndExtendCuratorAge } from './106-review-hermes-guards.js';

const TS = '2026-09-15T00:00:00.000Z';

beforeEach(() => {
  initTestDb();
  runMigrations(getDb());
  const db = getDb();
  db.prepare(
    `INSERT INTO agent_groups (id, name, folder, created_at) VALUES ('agent-1', 'Agent One', 'agent-one', ?)`,
  ).run(TS);
  for (const id of ['session-held', 'session-failed', 'session-pending']) {
    db.prepare(`INSERT INTO sessions (id, agent_group_id, thread_id, created_at) VALUES (?, 'agent-1', ?, ?)`).run(
      id,
      id,
      TS,
    );
  }
});

afterEach(() => closeDb());

function seedRun(args: {
  runId: string;
  sessionId: string;
  status: string;
  changeState: string;
  effectStatus: string;
}) {
  const db = getDb();
  db.prepare(
    `INSERT INTO review_runs (id, agent_group_id, session_id, source, snapshot_seq, status, created_at, updated_at)
     VALUES (?, 'agent-1', ?, 'sweep', 12, ?, ?, ?)`,
  ).run(args.runId, args.sessionId, args.status, TS, TS);
  db.prepare(
    `INSERT INTO review_changes (id, run_id, ordinal, target, action, state, created_at, updated_at)
     VALUES (?, ?, 0, 'CLAUDE.local.md', 'review_file_patch', ?, ?, ?)`,
  ).run(`${args.runId}-change`, args.runId, args.changeState, TS, TS);
  db.prepare(
    `INSERT INTO review_effects (id, run_id, change_id, kind, status, payload_json, last_error, created_at, updated_at)
     VALUES (?, ?, ?, 'verification', ?, ?, 'probe timed out', ?, ?)`,
  ).run(
    `${args.runId}-verify`,
    args.runId,
    `${args.runId}-change`,
    args.effectStatus,
    JSON.stringify({ probe: { message: 'm' } }),
    TS,
    TS,
  );
}

function effect(runId: string) {
  return getDb()
    .prepare(`SELECT status, payload_json, last_error FROM review_effects WHERE id = ?`)
    .get(`${runId}-verify`) as { status: string; payload_json: string; last_error: string | null };
}

function appliedSeq(sessionId: string) {
  return (
    getDb().prepare(`SELECT review_applied_seq FROM sessions WHERE id = ?`).get(sessionId) as {
      review_applied_seq: number | null;
    }
  ).review_applied_seq;
}

describe('migration 106: review hermes guards', () => {
  it('closes lingering verification effects as retired and releases only the watermarks they held', () => {
    seedRun({
      runId: 'held',
      sessionId: 'session-held',
      status: 'settled',
      changeState: 'applied',
      effectStatus: 'pending',
    });
    seedRun({
      runId: 'failed',
      sessionId: 'session-failed',
      status: 'failed',
      changeState: 'rolled_back',
      effectStatus: 'failed',
    });
    seedRun({
      runId: 'undecided',
      sessionId: 'session-pending',
      status: 'settled',
      changeState: 'pending_approval',
      effectStatus: 'pending',
    });

    migration106RetireVerificationEffectsAndExtendCuratorAge.up(getDb());

    for (const runId of ['held', 'failed', 'undecided']) {
      expect(effect(runId)).toMatchObject({ status: 'succeeded', last_error: null });
      expect(JSON.parse(effect(runId).payload_json)).toEqual({ probe: { message: 'm' }, outcome: 'retired' });
    }
    expect(appliedSeq('session-held')).toBe(12);
    expect(appliedSeq('session-failed')).toBeNull();
    expect(appliedSeq('session-pending')).toBeNull();
  });

  it('moves the old 30-day archive default to 90 and keeps explicit overrides', () => {
    const db = getDb();
    db.prepare(`INSERT INTO agent_groups (id, name, folder, created_at) VALUES ('agent-2', 'Two', 'two', ?)`).run(TS);
    db.prepare(`UPDATE agent_groups SET curator_drop_age_days = 30 WHERE id = 'agent-1'`).run();
    db.prepare(`UPDATE agent_groups SET curator_drop_age_days = 14 WHERE id = 'agent-2'`).run();

    migration106RetireVerificationEffectsAndExtendCuratorAge.up(db);

    expect(db.prepare(`SELECT id, curator_drop_age_days FROM agent_groups ORDER BY id`).all()).toEqual([
      { id: 'agent-1', curator_drop_age_days: 90 },
      { id: 'agent-2', curator_drop_age_days: 14 },
    ]);
  });
});
