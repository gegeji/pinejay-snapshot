import { describe, expect, it } from 'vitest';

import { parseGovernanceCase, parseGovernanceOperations, type GovernanceParseFailure } from './types.js';

describe('parseGovernanceOperations', () => {
  it('accepts typed lifecycle operations with reasons', () => {
    expect(
      parseGovernanceOperations([
        { op: 'update', memory_id: 'm1', content: 'current state', reason: 'clarify epistemic status' },
        { op: 'supersede', memory_id: 'm2', replacement_id: 'm3', reason: 'newer decision' },
        { op: 'move', memory_ids: ['m4', 'm5'], to_space: 'research', reason: 'separate domain' },
      ]),
    ).toHaveLength(3);
  });

  it('rejects unscoped or reasonless mutations', () => {
    expect(parseGovernanceOperations([{ op: 'archive', memory_id: 'm1' }])).toBeNull();
    expect(parseGovernanceOperations([{ op: 'move', memory_ids: ['m1'], reason: 'x' }])).toBeNull();
    expect(parseGovernanceOperations([{ op: 'delete', reason: 'x' }])).toBeNull();
  });

  it('drops an empty memory_ids instead of letting it shadow memory_id', () => {
    const parsed = parseGovernanceOperations([
      { op: 'archive', memory_id: 'm1', memory_ids: [], reason: 'stale' },
      { op: 'delete', memory_id: 'm2', memory_ids: ['  '], reason: 'corrupt' },
    ]);
    expect(parsed?.[0]?.memory_ids).toBeUndefined();
    expect(parsed?.[1]?.memory_ids).toBeUndefined();
  });

  it('names the field that failed so the agent can fix that field', () => {
    const failure: GovernanceParseFailure = {};
    expect(parseGovernanceOperations([{ op: 'move', memory_ids: ['m1'], reason: 'x' }], failure)).toBeNull();
    expect(failure.path).toBe('operations[0].to_space');
  });
});

describe('parseGovernanceCase revision contract', () => {
  const base = {
    case_id: 'case-r2',
    title: '第二版',
    scope: '测试',
    severity: 'medium',
    trigger: '用户退回',
    executive_conclusion: '重新核查完成。',
    current_state: '使用新步骤。',
    comparison: {
      older: { label: '旧', date: '2026-01-01', summary: '旧步骤', still_valid: ['门禁'], superseded: ['回收'] },
      current: { label: '新', date: '2026-01-02', summary: '新步骤', still_valid: ['门禁'], superseded: ['状态'] },
    },
    fact_chain: [
      { at: '1', title: '旧', explanation: '旧证据', evidence_refs: [] },
      { at: '2', title: '新', explanation: '新证据', evidence_refs: [] },
    ],
    timeline: [
      { at: '1', event: '旧' },
      { at: '2', event: '新' },
    ],
    evidence: [
      { source_type: 'memory', source_ref: 'm1', finding: '旧' },
      { source_type: 'thread', source_ref: 't1', finding: '新' },
    ],
    counterevidence_search: '查过反证。',
    root_causes: ['泛化'],
    risks: ['误报'],
    change_preview: { remove: '旧', write: '新', retain: '门禁' },
    decision: {
      question: '更新？',
      options: [
        { id: 'yes', label: '更新' },
        { id: 'no', label: '拒绝' },
      ],
      recommended_option: '更新',
      recommendation_reason: '证据充分',
    },
    operations: [{ op: 'update', memory_id: 'm1', content: 'new', reason: '修复' }],
  };

  it('names the offending option field instead of rejecting the whole case silently', () => {
    const failure: GovernanceParseFailure = {};
    const withoutOptionId = {
      ...base,
      decision: { ...base.decision, options: [{ label: '更新' }, { label: '拒绝' }] },
    };
    expect(parseGovernanceCase(withoutOptionId, failure)).toBeNull();
    expect(failure.path).toBe('decision.options[0].id');

    const badRisks: GovernanceParseFailure = {};
    expect(parseGovernanceCase({ ...base, risks: ['', '误报'] }, badRisks)).toBeNull();
    expect(badRisks.path).toBe('risks');
  });

  it('requires a complete explanation of user feedback for a revised case', () => {
    expect(parseGovernanceCase({ ...base, revision: { of_case_id: 'case-r1' } })).toBeNull();
    expect(
      parseGovernanceCase({
        ...base,
        revision: {
          of_case_id: 'case-r1',
          feedback_summary: '补充事故证据。',
          addressed_feedback: ['证据不足'],
          changes: ['新增最终取消记录'],
        },
      })?.revision,
    ).toEqual({
      of_case_id: 'case-r1',
      feedback_summary: '补充事故证据。',
      addressed_feedback: ['证据不足'],
      changes: ['新增最终取消记录'],
    });
  });
});
