import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb } from './connection.js';
import {
  beginNmemAuditSubmission,
  finishNmemAuditSubmission,
  getLatestNmemAuditSubmissionByTaskId,
  getNmemAuditSubmissionByMessageId,
  listNmemAuditSubmissionsByTaskId,
} from './nmem-audit-submissions.js';
import { initMigratedTestDb } from './__tests__/migrated-test-db.js';

beforeEach(() => {
  initMigratedTestDb();
});
afterEach(() => closeDb());

describe('nMem audit submission ledger', () => {
  it('stores the full report and cross-process turn snapshot', () => {
    const report = { title: '报告', nested: { evidence: ['a', 'b'] } };
    const started = beginNmemAuditSubmission({
      messageOutId: 'out-1',
      sourceSessionId: 'session-1',
      sourceAgentGroupId: 'talk_agent',
      turnContext: {
        classification: 'task',
        taskId: 'task-1',
        taskIds: ['task-1'],
        contributorIds: ['message-1'],
        incarnationId: 'inc-1',
      },
      report,
    });
    expect(started.replayed).toBe(false);
    expect(started.submission).toMatchObject({
      sourceTaskId: 'task-1',
      sourceIncarnationId: 'inc-1',
      status: 'processing',
      contributorIds: ['message-1'],
      report,
    });
    const finished = finishNmemAuditSubmission('out-1', {
      status: 'rejected',
      stage: 'report_validation',
      errorCode: 'REPORT_SCHEMA_INVALID',
      validationErrors: ['trace is required'],
    });
    expect(finished).toMatchObject({
      status: 'rejected',
      errorCode: 'REPORT_SCHEMA_INVALID',
      validationErrors: ['trace is required'],
    });
    expect(getLatestNmemAuditSubmissionByTaskId('task-1')?.id).toBe(started.submission.id);
  });

  it('uses message_out_id as the delivery replay idempotency key', () => {
    const input = {
      messageOutId: 'out-replay',
      sourceSessionId: 'session-1',
      sourceAgentGroupId: 'talk_agent',
      sourceTaskId: 'task-1',
      report: { title: 'first body' },
    };
    const first = beginNmemAuditSubmission(input);
    const replay = beginNmemAuditSubmission({ ...input, report: { title: 'ignored replay body' } });
    expect(replay.replayed).toBe(true);
    expect(replay.submission.id).toBe(first.submission.id);
    expect(getNmemAuditSubmissionByMessageId('out-replay')?.report).toEqual({ title: 'first body' });
  });

  it('preserves an explicit Host null instead of falling back to untrusted turn claims', () => {
    const started = beginNmemAuditSubmission({
      messageOutId: 'out-untrusted-turn',
      sourceSessionId: 'session-1',
      sourceAgentGroupId: 'talk_agent',
      sourceTaskId: null,
      sourceSeriesId: null,
      turnContext: { taskId: 'claimed-task', seriesId: 'claimed-series' },
      report: { title: 'body' },
    });
    expect(started.submission).toMatchObject({ sourceTaskId: null, sourceSeriesId: null });
  });

  it('lists every attempt for one task in newest-first order', () => {
    for (let index = 1; index <= 3; index += 1) {
      beginNmemAuditSubmission({
        messageOutId: `out-${index}`,
        sourceSessionId: 'session-1',
        sourceAgentGroupId: 'talk_agent',
        sourceTaskId: 'task-1',
        report: { attempt: index },
      });
      finishNmemAuditSubmission(`out-${index}`, {
        status: index === 3 ? 'accepted' : 'rejected',
        stage: index === 3 ? 'accepted_projection' : 'report_validation',
      });
      getDb()
        .prepare('UPDATE nmem_audit_submissions SET received_at = ? WHERE message_out_id = ?')
        .run(`2026-07-15T00:00:0${index}.000Z`, `out-${index}`);
    }
    expect(listNmemAuditSubmissionsByTaskId('task-1').map((submission) => submission.messageOutId)).toEqual([
      'out-3',
      'out-2',
      'out-1',
    ]);
  });

  it('creates the task, session and status indexes', () => {
    const indexes = getDb().prepare("PRAGMA index_list('nmem_audit_submissions')").all() as Array<{ name: string }>;
    expect(indexes.map((index) => index.name)).toEqual(
      expect.arrayContaining([
        'idx_nmem_audit_submissions_task',
        'idx_nmem_audit_submissions_session',
        'idx_nmem_audit_submissions_status',
      ]),
    );
  });
});
