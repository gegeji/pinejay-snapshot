import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb } from './connection.js';
import {
  createReviewRun,
  getReviewRun,
  getReviewRunByReportMessageId,
  listReviewChanges,
  listReviewEffects,
  listReviewEffectsByStatus,
  listReviewRuns,
  replaceReviewChanges,
  settleReviewRunByReportMessageId,
  ReviewReportConflictError,
  upsertStagedReviewChange,
  updateReviewChange,
  updateReviewEffect,
  updateReviewRun,
  upsertReviewEffect,
  type ReviewChangeState,
} from './review-runs.js';
import { initMigratedTestDb } from './__tests__/migrated-test-db.js';

beforeEach(() => {
  initMigratedTestDb();
  insertParents('agent-1', 'session-1');
});

afterEach(() => closeDb());

function insertParents(agentGroupId: string, sessionId: string): void {
  const db = getDb();
  db.prepare('INSERT INTO agent_groups (id, name, folder, created_at) VALUES (?, ?, ?, ?)').run(
    agentGroupId,
    agentGroupId,
    agentGroupId,
    '2026-08-19T00:00:00.000Z',
  );
  db.prepare('INSERT INTO sessions (id, agent_group_id, created_at) VALUES (?, ?, ?)').run(
    sessionId,
    agentGroupId,
    '2026-08-19T00:00:00.000Z',
  );
}

function createRun(id = 'run-1') {
  return createReviewRun({
    id,
    agentGroupId: 'agent-1',
    sessionId: 'session-1',
    source: 'sweep',
    snapshotSeq: 42,
    provider: 'claude-oauth',
    createdAt: '2026-08-19T01:00:00.000Z',
  });
}

describe('review runs', () => {
  it('creates, reads and updates one authoritative lifecycle row', () => {
    expect(createRun()).toMatchObject({
      id: 'run-1',
      agentGroupId: 'agent-1',
      sessionId: 'session-1',
      source: 'sweep',
      snapshotSeq: 42,
      status: 'dispatched',
      provider: 'claude-oauth',
      requestedCount: 0,
      completedAt: null,
    });

    const updated = updateReviewRun('run-1', {
      status: 'running',
      requestedCount: 3,
      reason: 'enough new chat content',
      updatedAt: '2026-08-19T01:01:00.000Z',
    });
    expect(updated).toMatchObject({
      status: 'running',
      requestedCount: 3,
      reason: 'enough new chat content',
      updatedAt: '2026-08-19T01:01:00.000Z',
    });
    expect(getReviewRun('missing')).toBeNull();
    expect(() => updateReviewRun('missing', { status: 'failed' })).toThrow('review run not found');
  });

  it('settles exactly once by report_message_id and returns the canonical row on replay', () => {
    createRun();
    const first = settleReviewRunByReportMessageId({
      runId: 'run-1',
      reportMessageId: 'report-message-1',
      verdict: 'changed',
      requestedCount: 2,
      appliedCount: 1,
      stagedCount: 1,
      reportDir: 'logs/review/run-1',
      completedAt: '2026-08-19T01:02:00.000Z',
    });
    expect(first.replayed).toBe(false);
    expect(first.run).toMatchObject({
      status: 'settled',
      verdict: 'changed',
      reportMessageId: 'report-message-1',
      requestedCount: 2,
      appliedCount: 1,
      stagedCount: 1,
      completedAt: '2026-08-19T01:02:00.000Z',
    });

    const replay = settleReviewRunByReportMessageId({
      runId: 'run-1',
      reportMessageId: 'report-message-1',
      verdict: 'changed',
      requestedCount: 2,
      appliedCount: 1,
      stagedCount: 1,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.run).toEqual(first.run);
    expect(getReviewRunByReportMessageId('report-message-1')).toEqual(first.run);
  });

  it('rejects a report id claimed by another run or a second report for one run', () => {
    createRun('run-1');
    createRun('run-2');
    settleReviewRunByReportMessageId({ runId: 'run-1', reportMessageId: 'report-1' });
    expect(() => settleReviewRunByReportMessageId({ runId: 'run-2', reportMessageId: 'report-1' })).toThrow(
      'already belongs to run run-1',
    );
    expect(() => settleReviewRunByReportMessageId({ runId: 'run-1', reportMessageId: 'report-2' })).toThrow(
      'already settled by report report-1',
    );
    expect(() => settleReviewRunByReportMessageId({ runId: 'run-1', reportMessageId: 'report-2' })).toThrow(
      ReviewReportConflictError,
    );
  });

  it('lists newest runs with optional group, status and limit filters', () => {
    insertParents('agent-2', 'session-2');
    createReviewRun({
      id: 'run-old',
      agentGroupId: 'agent-1',
      sessionId: 'session-1',
      source: 'sweep',
      snapshotSeq: 1,
      status: 'dispatched',
      createdAt: '2026-08-19T01:00:00.000Z',
    });
    createReviewRun({
      id: 'run-middle',
      agentGroupId: 'agent-1',
      sessionId: 'session-1',
      source: 'manual',
      snapshotSeq: 2,
      status: 'failed',
      createdAt: '2026-08-19T02:00:00.000Z',
    });
    createReviewRun({
      id: 'run-new',
      agentGroupId: 'agent-2',
      sessionId: 'session-2',
      source: 'manual',
      snapshotSeq: 3,
      status: 'settled',
      createdAt: '2026-08-19T03:00:00.000Z',
    });

    expect(listReviewRuns().map((run) => run.id)).toEqual(['run-new', 'run-middle', 'run-old']);
    expect(listReviewRuns({ agentGroupId: 'agent-1' }).map((run) => run.id)).toEqual(['run-middle', 'run-old']);
    expect(listReviewRuns({ status: 'failed' }).map((run) => run.id)).toEqual(['run-middle']);
    expect(listReviewRuns({ limit: 1 }).map((run) => run.id)).toEqual(['run-new']);
  });
});

describe('review changes', () => {
  it('uses staging_id as the idempotency key before a real approval id exists', () => {
    createRun();
    const first = upsertStagedReviewChange({
      runId: 'run-1',
      stagingId: 'rwstg-1',
      target: 'CLAUDE.local.md',
      action: 'review_file_patch',
      summary: 'Use concise replies',
      beforeHash: 'before',
      afterHash: 'after',
      diffText: '- verbose\n+ concise',
    });
    const replay = upsertStagedReviewChange({
      runId: 'run-1',
      stagingId: 'rwstg-1',
      target: 'CLAUDE.local.md',
      action: 'review_file_patch',
    });

    expect(first.replayed).toBe(false);
    expect(replay.replayed).toBe(true);
    expect(replay.change).toEqual(first.change);
    expect(listReviewChanges('run-1')).toHaveLength(1);
  });

  it('atomically replaces and orders candidates while retaining stable ids by ordinal', () => {
    createRun();
    const first = replaceReviewChanges('run-1', [
      { ordinal: 1, target: 'notes/my-role.md', action: 'update', summary: 'second' },
      { ordinal: 0, target: 'CLAUDE.local.md', action: 'update', summary: 'first' },
    ]);
    expect(first.map((change) => change.ordinal)).toEqual([0, 1]);
    const firstIds = first.map((change) => change.id);

    const replaced = replaceReviewChanges('run-1', [
      { ordinal: 0, target: 'CLAUDE.local.md', action: 'update', summary: 'revised first' },
      { ordinal: 1, target: 'notes/my-role.md', action: 'update', summary: 'revised second' },
    ]);
    expect(replaced.map((change) => change.id)).toEqual(firstIds);
    expect(replaced.map((change) => change.summary)).toEqual(['revised first', 'revised second']);
  });

  it('rolls back the whole replacement when any candidate violates the schema', () => {
    createRun();
    replaceReviewChanges('run-1', [{ ordinal: 0, target: 'CLAUDE.local.md', action: 'update' }]);

    expect(() =>
      replaceReviewChanges('run-1', [
        {
          ordinal: 1,
          target: 'CLAUDE.local.md',
          action: 'update',
          state: 'not-a-state' as ReviewChangeState,
        },
      ]),
    ).toThrow(/CHECK constraint failed/);
    expect(listReviewChanges('run-1')).toHaveLength(1);
    expect(listReviewChanges('run-1')[0]).toMatchObject({ ordinal: 0, state: 'proposed' });
  });

  it('updates approval and lifecycle fields without rewriting the proposal', () => {
    createRun();
    const [change] = replaceReviewChanges('run-1', [
      { ordinal: 0, target: 'CLAUDE.local.md', action: 'update', stagingId: 'rwstg-1' },
    ]);
    const updated = updateReviewChange(change.id, {
      state: 'pending_approval',
      approvalId: 'appr-1',
      updatedAt: '2026-08-19T01:04:00.000Z',
    });
    expect(updated).toMatchObject({
      id: change.id,
      state: 'pending_approval',
      stagingId: 'rwstg-1',
      approvalId: 'appr-1',
      updatedAt: '2026-08-19T01:04:00.000Z',
    });
  });
});

describe('review effects', () => {
  it('upserts one run-level effect across retries, including NULL change ids', () => {
    createRun();
    const pending = upsertReviewEffect({
      id: 'effect-1',
      runId: 'run-1',
      kind: 'notification',
      status: 'pending',
      payloadJson: '{"channel":"cli/local"}',
      createdAt: '2026-08-19T01:05:00.000Z',
    });
    const succeeded = upsertReviewEffect({
      id: 'ignored-retry-id',
      runId: 'run-1',
      kind: 'notification',
      status: 'succeeded',
      externalId: 'platform-message-1',
      attempts: 1,
    });

    expect(succeeded).toMatchObject({
      id: pending.id,
      changeId: null,
      status: 'succeeded',
      externalId: 'platform-message-1',
      attempts: 1,
      createdAt: pending.createdAt,
    });
    expect(listReviewEffects('run-1')).toHaveLength(1);
  });

  it('keeps change-scoped effects distinct and rejects cross-run change ids', () => {
    createRun('run-1');
    createRun('run-2');
    const [change] = replaceReviewChanges('run-1', [{ ordinal: 0, target: 'CLAUDE.local.md', action: 'update' }]);
    upsertReviewEffect({ runId: 'run-1', changeId: change.id, kind: 'approval', status: 'pending' });
    upsertReviewEffect({ runId: 'run-1', changeId: change.id, kind: 'notification', status: 'pending' });
    expect(listReviewEffects('run-1')).toHaveLength(2);
    expect(() =>
      upsertReviewEffect({ runId: 'run-2', changeId: change.id, kind: 'approval', status: 'pending' }),
    ).toThrow('does not belong to run run-2');
  });

  it('updates attempts and errors explicitly, including clearing an error', () => {
    createRun();
    const effect = upsertReviewEffect({
      runId: 'run-1',
      kind: 'notification',
      status: 'failed',
      attempts: 1,
      lastError: 'channel adapter returned no receipt',
    });
    const retried = updateReviewEffect(effect.id, {
      status: 'running',
      attempts: 2,
      lastError: null,
      updatedAt: '2026-08-19T01:06:00.000Z',
    });
    expect(retried).toMatchObject({
      status: 'running',
      attempts: 2,
      lastError: null,
      updatedAt: '2026-08-19T01:06:00.000Z',
    });
  });

  it('lists worker effects by status from oldest to newest with a limit', () => {
    createRun();
    upsertReviewEffect({
      runId: 'run-1',
      kind: 'notification',
      status: 'pending',
      createdAt: '2026-08-19T03:00:00.000Z',
    });
    upsertReviewEffect({
      runId: 'run-1',
      kind: 'approval',
      status: 'failed',
      createdAt: '2026-08-19T01:00:00.000Z',
    });
    getDb()
      .prepare(
        `INSERT INTO review_effects (id, run_id, change_id, kind, status, attempts, created_at, updated_at)
         VALUES ('effect-succeeded', 'run-1', NULL, 'rollback', 'succeeded', 1, ?, ?)`,
      )
      .run('2026-08-19T02:00:00.000Z', '2026-08-19T02:00:00.000Z');

    expect(listReviewEffectsByStatus(['pending', 'failed']).map((effect) => effect.status)).toEqual([
      'failed',
      'pending',
    ]);
    expect(listReviewEffectsByStatus(['pending', 'failed'], 1).map((effect) => effect.status)).toEqual(['failed']);
    expect(listReviewEffectsByStatus([], 10)).toEqual([]);
  });

  it('keeps rollback effects written by the retired verifier readable', () => {
    createRun();
    getDb()
      .prepare(
        `INSERT INTO review_effects
           (id, run_id, change_id, kind, status, external_id, payload_json,
            last_error, attempts, created_at, updated_at)
         VALUES ('effect-old-rollback', 'run-1', NULL, 'rollback', 'succeeded', NULL, NULL, NULL, 1, ?, ?)`,
      )
      .run('2026-09-10T00:00:00.000Z', '2026-09-10T00:00:00.000Z');

    expect(listReviewEffects('run-1')).toEqual([
      expect.objectContaining({ id: 'effect-old-rollback', kind: 'rollback', status: 'succeeded' }),
    ]);
  });
});
