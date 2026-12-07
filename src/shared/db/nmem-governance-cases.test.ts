import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { NmemGovernanceCase } from '../../extensions/nmem-governance/types.js';
import { PermanentDeliveryError } from '../../core/delivery/delivery-errors.js';
import { closeDb, getDb } from './connection.js';
import {
  beginNmemGovernanceCase,
  getNmemGovernanceCasesByTaskIds,
  getNmemGovernanceCaseByTaskId,
  getOpenRevisionGovernanceCaseForSession,
  getRecentlyDecidedGovernanceCaseForSession,
  listNmemGovernanceCaseVersions,
  updateNmemGovernanceCaseExecution,
  updateNmemGovernanceCaseReview,
} from './nmem-governance-cases.js';
import { initMigratedTestDb } from './__tests__/migrated-test-db.js';

function auditCase(caseId: string, revision?: NmemGovernanceCase['revision']): NmemGovernanceCase {
  return {
    case_id: caseId,
    title: '修订记忆回收步骤',
    scope: '非实时注入测试',
    severity: 'medium',
    trigger: '事故推翻旧步骤',
    executive_conclusion: '保留真实注入门禁，替换错误回收方式。',
    current_state: '最终投递状态必须是已送达。',
    visibility: 'private',
    comparison: {
      older: {
        label: '旧规则',
        date: '2026-06-14',
        summary: '数据库出现回复就通过。',
        still_valid: ['真实注入是门禁。'],
        superseded: ['数据库出现回复就通过。'],
      },
      current: {
        label: '当前规则',
        date: '2026-07-15',
        summary: '检查最终投递状态。',
        still_valid: ['真实注入是门禁。'],
        superseded: ['最终状态必须已送达。'],
      },
    },
    fact_chain: [
      { at: '2026-06-14', title: '写入旧规则', explanation: '当时没有最终状态检查。', evidence_refs: ['m1'] },
      { at: '2026-07-15', title: '事故推翻旧规则', explanation: '取消回复被误判通过。', evidence_refs: ['t1'] },
    ],
    timeline: [
      { at: '2026-06-14', event: '旧规则建立' },
      { at: '2026-07-15', event: '事故确认' },
    ],
    evidence: [
      { source_type: 'memory', source_ref: 'm1', finding: '旧规则原文。' },
      { source_type: 'thread', source_ref: 't1', finding: '事故原始记录。' },
    ],
    counterevidence_search: '没有发现修复后继续授权旧步骤的来源。',
    root_causes: ['错误泛化。'],
    risks: ['继续误报。'],
    change_preview: { remove: '数据库出现即通过。', write: '最终状态已送达才通过。', retain: '真实注入门禁。' },
    decision: {
      question: '是否更新？',
      options: [
        { id: 'update', label: '更新' },
        { id: 'leave', label: '保留' },
      ],
      recommended_option: '更新',
      recommendation_reason: '最小修复。',
    },
    operations: [{ op: 'update', memory_id: 'm1', content: 'new', reason: '替换错误步骤' }],
    revision,
  };
}

beforeEach(() => {
  initMigratedTestDb();
});

afterEach(() => closeDb());

describe('nMem governance case versions', () => {
  it('persists itemized execution progress independently from approval', () => {
    const created = beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-receipts'),
      sourceTaskId: 'task-receipts',
      sourceSessionId: 'session-1',
      sourceAgentGroupId: 'talk-agent',
    });

    expect(created).toMatchObject({ executionStatus: 'not_started', operationsTotal: 1, operationsApplied: 0 });
    updateNmemGovernanceCaseReview(created.caseId, { status: 'approved', decidedBy: 'owner' });
    updateNmemGovernanceCaseExecution(created.caseId, {
      status: 'applied',
      operationsTotal: 1,
      operationsApplied: 1,
      receipts: [{ index: 1, operation: 'update', memoryIds: ['m1'], status: 'applied', summary: 'updated' }],
      startedAt: '2026-07-21T10:00:00.000Z',
      completedAt: '2026-07-21T10:00:01.000Z',
    });

    expect(getNmemGovernanceCasesByTaskIds(['task-receipts']).get('task-receipts')).toMatchObject({
      reviewStatus: 'approved',
      executionStatus: 'applied',
      operationsTotal: 1,
      operationsApplied: 1,
      executionReceipts: [{ status: 'applied', memoryIds: ['m1'] }],
      executionCompletedAt: '2026-07-21T10:00:01.000Z',
    });
  });

  it('does not erase a recorded execution_completed_at when a later progress write omits it', () => {
    const created = beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-reentrant'),
      sourceTaskId: 'task-reentrant',
      sourceSessionId: 'session-1',
      sourceAgentGroupId: 'talk-agent',
    });
    updateNmemGovernanceCaseReview(created.caseId, { status: 'approved', decidedBy: 'owner' });

    updateNmemGovernanceCaseExecution(created.caseId, {
      status: 'applied',
      operationsTotal: 1,
      operationsApplied: 1,
      receipts: [{ index: 1, operation: 'update', memoryIds: ['m1'], status: 'applied', summary: 'updated' }],
      startedAt: '2026-07-21T10:00:00.000Z',
      completedAt: '2026-07-21T10:00:01.000Z',
    });

    updateNmemGovernanceCaseExecution(created.caseId, {
      status: 'applying',
      operationsTotal: 1,
      operationsApplied: 0,
      receipts: [],
      startedAt: null,
      completedAt: null,
    });

    expect(getNmemGovernanceCasesByTaskIds(['task-reentrant']).get('task-reentrant')).toMatchObject({
      executionStatus: 'applying',
      executionCompletedAt: '2026-07-21T10:00:01.000Z',
    });
  });

  it('preserves the returned version and makes the revised version current for the task', () => {
    const first = beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-1'),
      sourceTaskId: 'task-1',
      sourceSessionId: 'session-1',
      sourceAgentGroupId: 'talk-agent',
    });
    updateNmemGovernanceCaseReview(first.caseId, { status: 'revision_requested', reason: '证据不足' });

    const second = beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-1-r2', {
        of_case_id: first.caseId,
        feedback_summary: '补充真实事故的最终投递记录。',
        addressed_feedback: ['证据不足'],
        changes: ['新增最终取消状态证据。'],
      }),
      sourceSessionId: 'session-1',
      sourceAgentGroupId: 'talk-agent',
    });

    expect(second).toMatchObject({
      rootCaseId: first.caseId,
      parentCaseId: first.caseId,
      revisionNumber: 2,
      sourceTaskId: 'task-1',
      reviewStatus: 'awaiting_decision',
    });
    expect(getNmemGovernanceCaseByTaskId('task-1')?.caseId).toBe(second.caseId);
    expect(listNmemGovernanceCaseVersions(first.caseId).map((item) => item.caseId)).toEqual([
      first.caseId,
      second.caseId,
    ]);
  });

  it('rejects a revision whose parent was not returned for re-review', () => {
    const first = beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-2'),
      sourceTaskId: 'task-2',
      sourceSessionId: 'session-1',
      sourceAgentGroupId: 'talk-agent',
    });

    const attempt = () =>
      beginNmemGovernanceCase({
        auditCase: auditCase('nmem-case-2-r2', {
          of_case_id: first.caseId,
          feedback_summary: '试图绕过退回状态。',
          addressed_feedback: ['没有真实退回'],
          changes: ['伪造变化'],
        }),
        sourceSessionId: 'session-1',
        sourceAgentGroupId: 'talk-agent',
      });
    expect(attempt).toThrow('is not awaiting re-review');
    expect(attempt).toThrow(PermanentDeliveryError);
  });

  it('rejects a second revision under a new case_id while the parent is still un-superseded', () => {
    const first = beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-3'),
      sourceTaskId: 'task-3',
      sourceSessionId: 'session-1',
      sourceAgentGroupId: 'talk-agent',
    });
    updateNmemGovernanceCaseReview(first.caseId, { status: 'revision_requested', reason: '证据不足' });

    beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-3-r2a', {
        of_case_id: first.caseId,
        feedback_summary: '补充证据。',
        addressed_feedback: ['证据不足'],
        changes: ['新增证据。'],
      }),
      sourceSessionId: 'session-1',
      sourceAgentGroupId: 'talk-agent',
    });

    const attempt = () =>
      beginNmemGovernanceCase({
        auditCase: auditCase('nmem-case-3-r2b', {
          of_case_id: first.caseId,
          feedback_summary: '补充证据（重试）。',
          addressed_feedback: ['证据不足'],
          changes: ['新增证据。'],
        }),
        sourceSessionId: 'session-1',
        sourceAgentGroupId: 'talk-agent',
      });
    expect(attempt).toThrow(/already exists as nmem-case-3-r2a/);
    expect(attempt).toThrow(PermanentDeliveryError);
  });

  it('permanently rejects a replay of the same case_id carrying a different payload', () => {
    beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-replay'),
      sourceTaskId: 'task-replay',
      sourceSessionId: 'session-1',
      sourceAgentGroupId: 'talk-agent',
    });

    const attempt = () =>
      beginNmemGovernanceCase({
        auditCase: { ...auditCase('nmem-case-replay'), title: '修订记忆回收步骤（改写标题）' },
        sourceTaskId: 'task-replay',
        sourceSessionId: 'session-1',
        sourceAgentGroupId: 'talk-agent',
      });
    expect(attempt).toThrow('governance case replay changed payload');
    expect(attempt).toThrow(PermanentDeliveryError);
  });

  it('returns the stored row for an identical-payload replay instead of throwing', () => {
    const first = beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-replay-identical'),
      sourceTaskId: 'task-replay-identical',
      sourceSessionId: 'session-1',
      sourceAgentGroupId: 'talk-agent',
    });

    const replayed = beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-replay-identical'),
      sourceTaskId: 'task-replay-identical',
      sourceSessionId: 'session-1',
      sourceAgentGroupId: 'talk-agent',
    });
    expect(replayed).toEqual(first);
  });
});

describe('getOpenRevisionGovernanceCaseForSession', () => {
  it('returns null when the session has no case awaiting revision', () => {
    beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-open-1'),
      sourceTaskId: 'task-open-1',
      sourceSessionId: 'session-open',
      sourceAgentGroupId: 'talk-agent',
    });
    expect(getOpenRevisionGovernanceCaseForSession('session-open')).toBeNull();
  });

  it('finds the still-open case after the user clicks revise', () => {
    const created = beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-open-2'),
      sourceTaskId: 'task-open-2',
      sourceSessionId: 'session-open',
      sourceAgentGroupId: 'talk-agent',
    });
    updateNmemGovernanceCaseReview(created.caseId, { status: 'revision_requested', reason: '证据不足' });

    const open = getOpenRevisionGovernanceCaseForSession('session-open');
    expect(open).toMatchObject({
      caseId: created.caseId,
      sourceTaskId: 'task-open-2',
      reviewStatus: 'revision_requested',
    });
  });

  it('also matches an explicitly reopened rejected case', () => {
    const created = beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-open-3'),
      sourceTaskId: 'task-open-3',
      sourceSessionId: 'session-open-3',
      sourceAgentGroupId: 'talk-agent',
    });
    updateNmemGovernanceCaseReview(created.caseId, { status: 'rejected', decidedBy: 'owner' });
    updateNmemGovernanceCaseReview(created.caseId, { status: 'reopened', reason: '用户从 Web 明确重新打开' });

    expect(getOpenRevisionGovernanceCaseForSession('session-open-3')).toMatchObject({
      caseId: created.caseId,
      sourceTaskId: 'task-open-3',
      reviewStatus: 'reopened',
    });
  });

  it('never returns a case that is still awaiting its first decision', () => {
    beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-open-4'),
      sourceTaskId: 'task-open-4',
      sourceSessionId: 'session-open-4',
      sourceAgentGroupId: 'talk-agent',
    });
    expect(getOpenRevisionGovernanceCaseForSession('session-open-4')).toBeNull();
  });

  it("scopes strictly to the requested session and ignores another session's open revision", () => {
    const created = beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-open-5'),
      sourceTaskId: 'task-open-5',
      sourceSessionId: 'session-open-5a',
      sourceAgentGroupId: 'talk-agent',
    });
    updateNmemGovernanceCaseReview(created.caseId, { status: 'revision_requested', reason: '证据不足' });
    expect(getOpenRevisionGovernanceCaseForSession('session-open-5b')).toBeNull();
  });
});

describe('getRecentlyDecidedGovernanceCaseForSession', () => {
  it('finds a just-approved case within the recency window', () => {
    const created = beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-decided-1'),
      sourceTaskId: 'task-decided-1',
      sourceSessionId: 'session-decided',
      sourceAgentGroupId: 'talk-agent',
    });
    updateNmemGovernanceCaseReview(created.caseId, { status: 'approved', decidedBy: 'owner' });

    expect(getRecentlyDecidedGovernanceCaseForSession('session-decided')).toMatchObject({
      caseId: created.caseId,
      sourceTaskId: 'task-decided-1',
      reviewStatus: 'approved',
    });
  });

  it('also finds an explicitly rejected case within the recency window', () => {
    const created = beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-decided-2'),
      sourceTaskId: 'task-decided-2',
      sourceSessionId: 'session-decided-2',
      sourceAgentGroupId: 'talk-agent',
    });
    updateNmemGovernanceCaseReview(created.caseId, { status: 'rejected', decidedBy: 'owner' });

    expect(getRecentlyDecidedGovernanceCaseForSession('session-decided-2')).toMatchObject({
      caseId: created.caseId,
      reviewStatus: 'rejected',
    });
  });

  it('does not reach past the recency window — an old decision must not attach to a later, unrelated turn', () => {
    const created = beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-decided-3'),
      sourceTaskId: 'task-decided-3',
      sourceSessionId: 'session-decided-3',
      sourceAgentGroupId: 'talk-agent',
    });
    updateNmemGovernanceCaseReview(created.caseId, { status: 'approved', decidedBy: 'owner' });

    const farFuture = new Date(Date.now() + 2 * 60 * 60 * 1000);
    expect(getRecentlyDecidedGovernanceCaseForSession('session-decided-3', farFuture)).toBeNull();
  });

  it('never returns a case still awaiting a decision (not yet terminal)', () => {
    beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-decided-4'),
      sourceTaskId: 'task-decided-4',
      sourceSessionId: 'session-decided-4',
      sourceAgentGroupId: 'talk-agent',
    });
    expect(getRecentlyDecidedGovernanceCaseForSession('session-decided-4')).toBeNull();
  });

  it('scopes strictly to the requested session', () => {
    const created = beginNmemGovernanceCase({
      auditCase: auditCase('nmem-case-decided-5'),
      sourceTaskId: 'task-decided-5',
      sourceSessionId: 'session-decided-5a',
      sourceAgentGroupId: 'talk-agent',
    });
    updateNmemGovernanceCaseReview(created.caseId, { status: 'approved', decidedBy: 'owner' });
    expect(getRecentlyDecidedGovernanceCaseForSession('session-decided-5b')).toBeNull();
  });
});

it('reads legacy null metadata and drops malformed optional references without changing diagnostics', async () => {
  const { productFailure } = await import('../i18n/product-errors.js');
  const { updateNmemGovernanceCaseDelivery, getNmemGovernanceCaseById } = await import('./nmem-governance-cases.js');
  beginNmemGovernanceCase({
    auditCase: auditCase('typed-case'),
    sourceSessionId: 'synthetic-session',
    sourceAgentGroupId: 'synthetic-group',
  });
  updateNmemGovernanceCaseDelivery('typed-case', {
    status: 'failed',
    deliveryError: 'historical diagnostic',
    deliveryFailure: productFailure('governance_approval_failed', {}),
  });
  expect(getNmemGovernanceCaseById('typed-case')!.deliveryFailure?.code).toBe('governance_approval_failed');
  getDb()
    .prepare(
      'UPDATE nmem_governance_cases SET delivery_failure_json = ?, execution_failure_json = ?, execution_receipts_json = ? WHERE case_id = ?',
    )
    .run(
      JSON.stringify({
        code: 'governance_approval_failed',
        message: { key: 'productError.governanceAdminRequired', params: {} },
      }),
      'invalid json',
      JSON.stringify([
        {
          index: 1,
          operation: 'archive',
          memoryIds: ['synthetic-memory'],
          status: 'skipped',
          summary: 'legacy summary',
          summaryMessage: { key: 'auditDelivery.skipped', params: { unexpected: 'x' } },
        },
      ]),
      'typed-case',
    );
  const invalid = getNmemGovernanceCaseById('typed-case')!;
  expect(invalid.deliveryFailure).toBeUndefined();
  expect(invalid.executionFailure).toBeUndefined();
  expect(invalid.deliveryError).toBe('historical diagnostic');
  expect(invalid.executionReceipts[0]!.summary).toBe('legacy summary');
  expect(invalid.executionReceipts[0]!.summaryMessage).toBeUndefined();
});

it('keeps a controlled reason reference through status changes, then clears it for free feedback', async () => {
  const { message } = await import('../i18n/messages.js');
  const { getNmemGovernanceCaseById } = await import('./nmem-governance-cases.js');
  beginNmemGovernanceCase({
    auditCase: auditCase('reason-case'),
    sourceSessionId: 'synthetic-session',
    sourceAgentGroupId: 'synthetic-group',
  });
  updateNmemGovernanceCaseReview('reason-case', {
    status: 'revision_requested',
    reason: '证据不足',
    reasonMessage: message('auditDelivery.evidence', {}),
  });
  updateNmemGovernanceCaseReview('reason-case', { status: 'reopened', reason: null });
  expect(getNmemGovernanceCaseById('reason-case')!.reviewReasonMessage?.key).toBe('auditDelivery.evidence');
  updateNmemGovernanceCaseReview('reason-case', { status: 'revision_requested', reason: 'free feedback 原样' });
  expect(getNmemGovernanceCaseById('reason-case')!.reviewReason).toBe('free feedback 原样');
  expect(getNmemGovernanceCaseById('reason-case')!.reviewReasonMessage).toBeUndefined();
});
