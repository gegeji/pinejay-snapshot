import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conditionsFrom } from './conditions.js';
import { closeDeployed } from './integration-sweep.js';
import { materialize } from './history-diff.js';
import { WorkStore } from './store.js';
import type { ExecutionReport, NewWorkItem } from './types.js';

const sha = 'a'.repeat(40);
const input: NewWorkItem = {
  title: '摘要按时段送达',
  kind: 'bug',
  module: '邮件摘要',
  purpose: '每个窗口覆盖上一个时段',
  impact: '旧邮件反复推送',
  description: '按时段取邮件',
  acceptance: [
    '窗口只取上一个时段的邮件；有测试',
    { text: '部署后三天内没有重复摘要', check: 'production', via: '/api/runtime-board/events?kinds=email.digest' },
    { text: '用户确认摘要读起来按时段', check: 'user', label: 'Look at it' },
  ],
};
const report: ExecutionReport = {
  summary: '按时段取邮件',
  changes: ['digest window'],
  evidence: ['unit tests'],
  remaining: [],
  revision: sha,
  usage: { inputTokens: 10, cachedTokens: null, outputTokens: 10 },
};
let directory: string;
let file: string;
let store: WorkStore;
let sessions = 0;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'development-conditions-'));
  file = path.join(directory, 'items.sqlite');
  store = new WorkStore(file);
});
afterEach(() => {
  vi.useRealTimers();
  store.close();
  fs.rmSync(directory, { recursive: true, force: true });
});
function ready(item: NewWorkItem = input) {
  const created = store.create(item);
  const pending = store.design(created.id, { size: 'small', scope: ['src/'], plan: 'p', topic: 't' }, 'r');
  store.decideApproval(created.id, pending.approval!.id, 'approved', 'owner');
  return created.id;
}
function claim(id: string, role: 'implementation' | 'verification', agent: string) {
  const session = `claude-1789500000000-c${(sessions += 1)}`;
  store.recordSession({ id: session, tool: 'claude', cwd: directory, branch: 'main' });
  return store.claim({ itemId: id, role, agent, session, topic: 't', worktree: directory });
}
function implemented(item: NewWorkItem = input) {
  const id = ready(item);
  store.finish(claim(id, 'implementation', 'impl').id, report);
  return id;
}
const results = (met: boolean[]) =>
  met.map((value, index) => ({ id: `c${index + 1}`, met: value, evidence: `checked ${index + 1}` }));

describe('acceptance conditions', () => {
  it('parses plain strings as code conditions and requires an interface for production checks', () => {
    expect(conditionsFrom(['a'])).toEqual([{ id: 'c1', text: 'a', check: 'code', state: 'open' }]);
    expect(() => conditionsFrom([{ text: 'p', check: 'production' }])).toThrow('via');
    expect(() => conditionsFrom([{ text: 'c', notBefore: '2026-11-01' }])).toThrow('notBefore');
    expect(() => conditionsFrom([{ text: 'u', check: 'user', via: '/x' }])).toThrow('via applies');
    expect(() => store.create({ ...input, acceptance: [input.acceptance[2]] })).toThrow('code condition');
  });
  it('records verification per code condition and leaves production and user conditions alone', () => {
    const multi = { ...input, acceptance: ['code one', 'code two', ...input.acceptance.slice(1)] };
    const id = implemented(multi);
    const review = claim(id, 'verification', 'reviewer');
    expect(() => store.finish(review.id, { ...report, conditions: results([true]) })).toThrow('c1, c2');
    expect(() => store.finish(review.id, { ...report, verdict: 'pass', conditions: results([true, false]) })).toThrow(
      'contradicts',
    );
    const failed = store.finish(review.id, { ...report, conditions: results([true, false]) });
    expect(failed.item.status).toBe('ready');
    expect(failed.executions.at(-1)!.report!.verdict).toBe('fail');
    expect(failed.item.acceptance.every((condition) => condition.state === 'open')).toBe(true);

    store.finish(claim(id, 'implementation', 'impl2').id, report);
    const passed = store.finish(claim(id, 'verification', 'reviewer2').id, {
      ...report,
      conditions: results([true, true]),
    });
    expect(passed.item.status).toBe('awaiting-integration');
    expect(passed.item.acceptance.map((condition) => condition.state)).toEqual(['met', 'met', 'open', 'open']);
    expect(passed.item.acceptance[0].evidence).toMatchObject({ text: 'checked 1', revision: sha });
  });
  it('lets only the Host record user confirmation, and only after the code conditions pass', () => {
    const id = implemented();
    expect(() => store.confirmCondition(id, 'c3', 'owner')).toThrow('code conditions pass');
    store.finish(claim(id, 'verification', 'reviewer').id, { ...report, verdict: 'pass', acceptanceEvidence: ['ok'] });
    expect(() => store.recordCondition(id, { condition: 'c3', evidence: 'looks fine', by: 'agent' })).toThrow(
      'Only the user',
    );
    expect(() => store.confirmCondition(id, 'c2', 'owner')).toThrow('not a user condition');
    const confirmed = store.confirmCondition(id, 'c3', 'owner', {
      channel: 'telegram',
      userId: 'telegram:1',
      chatId: -1,
      messageId: 2,
      callbackId: 'cb',
    });
    expect(confirmed.acceptance[2]).toMatchObject({
      state: 'met',
      evidence: { by: 'owner', origin: { channel: 'telegram' } },
    });
    expect(store.confirmCondition(id, 'c3', 'owner').acceptance[2].state).toBe('met');
    expect(store.get(id).item.status).toBe('awaiting-integration');
    expect(() =>
      store.recordCondition(id, { condition: 'c2', evidence: 'no duplicates 3 days', by: 'host-a' }),
    ).toThrow('integrated');
    expect(store.complete(id, sha).status).toBe('follow-up');
    expect(store.recordCondition(id, { condition: 'c2', evidence: 'no duplicates 3 days', by: 'host-a' }).status).toBe(
      'done',
    );
  });
  it('closes into follow-up while production or user checks remain, and finishes once they are resolved', () => {
    const id = implemented();
    store.finish(claim(id, 'verification', 'reviewer').id, { ...report, verdict: 'pass', acceptanceEvidence: ['ok'] });
    const live = store.complete(id, sha);
    expect(live).toMatchObject({ status: 'follow-up', integratedRevision: sha });
    expect(store.complete(id, sha)).toMatchObject({ status: 'follow-up', integratedRevision: sha });
    expect(store.confirmCondition(id, 'c3', 'owner').status).toBe('follow-up');
    expect(store.waiveCondition(id, 'c2', 'owner', 'the digest is gone').status).toBe('done');
  });
  it('closes straight to done when no production or user check is open', () => {
    const id = implemented({ ...input, acceptance: ['only code'] });
    store.finish(claim(id, 'verification', 'reviewer').id, { ...report, verdict: 'pass', acceptanceEvidence: ['ok'] });
    expect(store.complete(id, sha)).toMatchObject({ status: 'done', integratedRevision: sha });
  });
  it('reads a stored awaiting-confirmation item by the new rule', () => {
    const id = implemented();
    store.finish(claim(id, 'verification', 'reviewer').id, { ...report, verdict: 'pass', acceptanceEvidence: ['ok'] });
    store.close();
    const db = new Database(file);
    const row = db.prepare('SELECT payload FROM work_items WHERE id=?').get(id) as { payload: string };
    db.prepare('UPDATE work_items SET payload=? WHERE id=?').run(
      JSON.stringify({ ...JSON.parse(row.payload), status: 'awaiting-confirmation' }),
      id,
    );
    db.close();
    store = new WorkStore(file);
    expect(store.get(id).item.status).toBe('awaiting-integration');
  });
  it('waives a condition only with a reason, at any open stage', () => {
    const id = ready();
    expect(() => store.waiveCondition(id, 'c3', 'owner', '')).toThrow('reason');
    expect(store.waiveCondition(id, 'c3', 'owner', 'feature removed').acceptance[2]).toMatchObject({
      state: 'waived',
      waiver: { reason: 'feature removed', by: 'owner' },
    });
    expect(() => store.waiveCondition(id, 'c3', 'owner', 'again')).toThrow('already waived');
  });
  it("records the user's confirmation and waiver for an agent, keeps their words and can take it back", () => {
    const id = implemented();
    store.finish(claim(id, 'verification', 'reviewer').id, { ...report, verdict: 'pass', acceptanceEvidence: ['ok'] });
    const quote = '确认，摘要读起来没问题';
    expect(() => store.confirmDelegated(id, { condition: 'c3', authorizedBy: ' ', by: 'agent' })).toThrow(
      'authorizedBy',
    );
    expect(() => store.confirmDelegated(id, { condition: 'c2', authorizedBy: quote, by: 'agent' })).toThrow(
      'not a user condition',
    );
    expect(() => store.waiveDelegated(id, { condition: 'c3', authorizedBy: quote, by: 'agent', reason: '' })).toThrow(
      'reason',
    );
    const confirmed = store.confirmDelegated(id, { condition: 'c3', authorizedBy: quote, by: 'agent' });
    expect(confirmed.acceptance[2]).toMatchObject({
      state: 'met',
      evidence: { by: 'agent', origin: { channel: 'delegated', authorizedBy: quote, by: 'agent' } },
    });
    const waived = store.waiveDelegated(id, {
      condition: 'c2',
      authorizedBy: '这条不用核对了',
      by: 'agent',
      reason: 'no longer relevant',
    });
    expect(waived.acceptance[1]).toMatchObject({
      state: 'waived',
      waiver: { reason: 'no longer relevant', by: 'agent', authorizedBy: '这条不用核对了' },
    });
    expect(() => store.unrecordDelegated(id, { condition: 'c3', by: 'agent', reason: '' })).toThrow('reason');
    const reopened = store.unrecordDelegated(id, { condition: 'c3', by: 'agent', reason: 'misheard' });
    expect(reopened.acceptance[2]).toEqual({
      id: 'c3',
      text: '用户确认摘要读起来按时段',
      check: 'user',
      label: 'Look at it',
      state: 'open',
    });
    expect(store.get(id).history?.some((entry) => entry.reason?.includes('confirmed by the user'))).toBe(true);
    expect(store.unrecordDelegated(id, { condition: 'c2', by: 'agent', reason: 'mistake' }).acceptance[1].state).toBe(
      'open',
    );
  });
  it('keeps an agent-recorded waiver of a code condition reversible until an explicit close', () => {
    const production = { text: '部署后没有重复摘要', check: 'production' as const, via: '/api/runtime-board/events' };
    const id = implemented({ ...input, acceptance: ['code one', 'code two', production] });
    store.waiveDelegated(id, { condition: 'c2', authorizedBy: '第二条不用验了', by: 'agent', reason: 'covered' });
    store.finish(claim(id, 'verification', 'reviewer').id, {
      ...report,
      verdict: 'pass',
      conditions: [{ id: 'c1', met: true, evidence: 'ok' }],
    });
    expect(store.get(id).item.status).toBe('awaiting-integration');
    expect(closeDeployed(store, { contains: () => true, proposalExists: () => false }).closed).toEqual([id]);
    expect(store.get(id).item.status).toBe('follow-up');
    store.recordCondition(id, { condition: 'c3', evidence: 'none repeated', by: 'deployer' });
    expect(store.get(id).item.status).toBe('follow-up');
    expect(closeDeployed(store, { contains: () => true, proposalExists: () => false }).closed).toEqual([]);
    expect(store.unrecordDelegated(id, { condition: 'c2', by: 'agent', reason: 'misheard' }).status).toBe(
      'awaiting-verification',
    );
    store.waiveDelegated(id, { condition: 'c2', authorizedBy: '第二条不用验了', by: 'agent', reason: 'covered' });
    expect(store.get(id).item.status).toBe('follow-up');
    expect(store.complete(id, sha).status).toBe('done');
    expect(() => store.unrecordDelegated(id, { condition: 'c2', by: 'agent', reason: 'x' })).toThrow('closed');
  });
  it('derives no implementing or verifying stage: running work stays to do or in review and is flagged', () => {
    const id = ready({ ...input, acceptance: ['code one'] });
    const first = claim(id, 'implementation', 'impl');
    expect(store.get(id).item.status).toBe('ready');
    expect(store.eligible('implementation')).toEqual([]);
    store.finish(first.id, report);
    expect(store.get(id).item.status).toBe('awaiting-verification');
    const rework = claim(id, 'implementation', 'impl');
    expect(store.view(id)).toMatchObject({
      item: { status: 'awaiting-verification', stage: 'review', flags: ['running'] },
    });
    store.finish(rework.id, report);
    const review = claim(id, 'verification', 'reviewer');
    expect(store.view(id)).toMatchObject({
      item: { status: 'awaiting-verification', stage: 'review', flags: ['running'] },
    });
    expect(store.eligible('verification')).toEqual([]);
    expect(store.find({}).items[0]).toMatchObject({ id, status: 'awaiting-verification', stage: 'review' });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse(review.deadline) + 1);
    expect(store.recoverExpired()).toEqual([review.id]);
    expect(store.get(id).item.status).toBe('awaiting-verification');
    expect(store.eligible('verification').map((item) => item.id)).toEqual([id]);
    expect(store.get(id).history?.some((entry) => entry.to === 'implementing' || entry.to === 'verifying')).toBe(false);
  });
  it('shows an absorbed item as withdrawn and names the item it went into', () => {
    const keeper = ready({ ...input, acceptance: ['keeper code'] });
    const merged = ready({ ...input, acceptance: ['merged code'] });
    store.absorb(merged, { into: keeper, reason: 'same fix', by: 'agent' });
    expect(store.view(merged)).toMatchObject({
      item: { status: 'absorbed', stage: 'withdrawn' },
      absorbedInto: keeper,
    });
    expect(store.find({ closed: true }).items.find((item) => item.id === merged)).toMatchObject({
      stage: 'withdrawn',
      absorbedInto: keeper,
    });
  });
  it('rewords an open user condition without touching the stage, results or authorization', () => {
    const id = implemented();
    store.finish(claim(id, 'verification', 'reviewer').id, { ...report, verdict: 'pass', acceptanceEvidence: ['ok'] });
    const before = store.get(id).item;
    const wording = {
      condition: 'c3',
      label: '看摘要分段',
      text: '看一下摘要是不是按时段分开',
      reason: 'plain words',
      by: 'agent',
    };
    const after = store.relabelUserCondition(id, wording);
    expect(after.acceptance[2]).toMatchObject({
      id: 'c3',
      check: 'user',
      state: 'open',
      label: '看摘要分段',
      text: wording.text,
    });
    expect({ ...after, acceptance: [], updatedAt: '', reason: '', history: undefined }).toEqual({
      ...before,
      acceptance: [],
      updatedAt: '',
      reason: '',
      history: undefined,
    });
    expect(after.acceptance.slice(0, 2)).toEqual(before.acceptance.slice(0, 2));
    const db = new Database(file, { readonly: true });
    const rows = (
      db.prepare('SELECT payload FROM work_history WHERE item_id=? ORDER BY rowid').all(id) as { payload: string }[]
    ).map((row) => JSON.parse(row.payload));
    db.close();
    const folded = materialize(rows);
    expect(folded.at(-2)?.snapshot?.acceptance[2]).toMatchObject({
      label: 'Look at it',
      text: '用户确认摘要读起来按时段',
    });
    expect(folded.at(-1)?.snapshot?.acceptance[2]).toMatchObject({ label: '看摘要分段' });
  });
  it('refuses to reword anything but an open user condition or with unreadable wording', () => {
    const id = implemented();
    const wording = {
      condition: 'c3',
      label: '看摘要分段',
      text: '看一下摘要是不是按时段分开',
      reason: 'r',
      by: 'agent',
    };
    expect(() => store.relabelUserCondition(id, { ...wording, condition: 'c1' })).toThrow('not a user condition');
    expect(() => store.relabelUserCondition(id, { ...wording, reason: ' ' })).toThrow('reason');
    expect(() => store.relabelUserCondition(id, { ...wording, label: '' })).toThrow('label');
    expect(() => store.relabelUserCondition(id, { ...wording, label: 'x'.repeat(31) })).toThrow('at most 30');
    expect(() =>
      store.relabelUserCondition(id, { ...wording, text: 'see src/extensions/development/store.ts' }),
    ).toThrow('read by the user');
    store.finish(claim(id, 'verification', 'reviewer').id, { ...report, verdict: 'pass', acceptanceEvidence: ['ok'] });
    store.confirmCondition(id, 'c3', 'owner');
    expect(() => store.relabelUserCondition(id, wording)).toThrow('already met');
  });
  it('refuses to take back what the user recorded on the website or in Telegram', () => {
    const id = implemented();
    store.finish(claim(id, 'verification', 'reviewer').id, { ...report, verdict: 'pass', acceptanceEvidence: ['ok'] });
    store.confirmCondition(id, 'c3', 'owner');
    expect(() => store.unrecordDelegated(id, { condition: 'c3', by: 'agent', reason: 'x' })).toThrow(
      'cannot be undone',
    );
    store.waiveCondition(id, 'c2', 'owner', 'gone');
    expect(() => store.unrecordDelegated(id, { condition: 'c2', by: 'agent', reason: 'x' })).toThrow(
      'cannot be undone',
    );
    expect(() => store.unrecordDelegated(id, { condition: 'c1', by: 'agent', reason: 'x' })).toThrow(
      'cannot be undone',
    );
  });
  it('transfers an open condition to another open item, which then waits for it', () => {
    const id = implemented();
    store.finish(claim(id, 'verification', 'reviewer').id, { ...report, verdict: 'pass', acceptanceEvidence: ['ok'] });
    const other = implemented({ ...input, acceptance: ['other code'] });
    store.finish(claim(other, 'verification', 'reviewer-other').id, {
      ...report,
      verdict: 'pass',
      acceptanceEvidence: ['ok'],
    });
    expect(() => store.transferCondition(id, { condition: 'c2', to: id, reason: 'r', by: 'a' })).toThrow('another');
    const moved = store.transferCondition(id, { condition: 'c2', to: other, reason: 'continues there', by: 'agent' });
    expect(moved.acceptance[1]).toMatchObject({
      state: 'transferred',
      transferredTo: { item: other, condition: 'c2' },
    });
    const receiver = store.get(other).item;
    expect(receiver.status).toBe('awaiting-integration');
    expect(store.complete(other, sha).status).toBe('follow-up');
    expect(receiver.acceptance[1]).toMatchObject({
      check: 'production',
      state: 'open',
      transferredFrom: { item: id, condition: 'c2' },
    });
  });
  it('absorbs an item into another, moving its open conditions and satisfying dependents when that closes', () => {
    const merged = ready();
    const keeper = implemented({ ...input, acceptance: ['keeper code'] });
    const dependent = ready({ ...input, acceptance: ['dependent code'], dependencies: [merged] });
    expect(store.eligible('implementation').map((item) => item.id)).toEqual([merged]);
    expect(() => store.transition(merged, 'absorbed', 'merged')).toThrow('absorb');
    const absorbed = store.absorb(merged, { into: keeper, reason: 'same fix', by: 'agent' });
    expect(absorbed).toMatchObject({ status: 'absorbed', absorbedInto: keeper });
    expect(store.get(keeper).item.acceptance.map((condition) => condition.text)).toEqual([
      'keeper code',
      ...input.acceptance.map((condition) => (typeof condition === 'string' ? condition : condition.text)),
    ]);
    expect(store.eligible('implementation').map((item) => item.id)).not.toContain(dependent);
    store.waiveCondition(keeper, 'c3', 'owner', 'covered by keeper');
    store.waiveCondition(keeper, 'c4', 'owner', 'covered by keeper');
    store.finish(claim(keeper, 'verification', 'reviewer').id, {
      ...report,
      conditions: results([true, true]),
    });
    expect(store.complete(keeper, sha).status).toBe('done');
    expect(store.eligible('implementation').map((item) => item.id)).toContain(dependent);
  });
  it('keeps a partial implementation to do, flagged partial, until the rest is submitted', () => {
    const id = ready();
    const first = claim(id, 'implementation', 'impl');
    expect(store.get(id).item.status).toBe('ready');
    expect(store.view(id)).toMatchObject({ item: { status: 'ready', stage: 'todo', flags: ['running'] } });
    expect(() => store.finish(first.id, { ...report, partial: true })).toThrow('remaining');
    const partial = store.finish(first.id, { ...report, partial: true, remaining: ['window boundary tests'] });
    expect(partial.item).toMatchObject({ status: 'ready', revision: null });
    expect(store.view(id)).toMatchObject({ item: { stage: 'todo', flags: ['partial'] } });
    expect(store.eligible('implementation').map((item) => item.id)).toEqual([id]);
    expect(store.eligible('verification')).toEqual([]);
    expect(store.finish(claim(id, 'implementation', 'impl').id, report).item.status).toBe('awaiting-verification');
  });
  it('withdraws with the reason kind and reopens without it', () => {
    const id = ready();
    expect(() => store.transition(id, 'withdrawn', 'r', undefined, 'gone' as never)).toThrow('withdrawal');
    expect(
      store.transition(id, 'withdrawn', 'superseded by the redesign', undefined, 'obsolete').withdrawal,
    ).toMatchObject({
      kind: 'obsolete',
    });
    expect(store.transition(id, 'proposed', 'reconsider').withdrawal).toBeUndefined();
  });
});

describe('changes that affect only part of the review', () => {
  const other = 'b'.repeat(40);
  function passed(item: NewWorkItem = input) {
    const id = implemented(item);
    store.finish(claim(id, 'verification', 'reviewer').id, { ...report, verdict: 'pass', acceptanceEvidence: ['ok'] });
    return id;
  }
  it('keeps approval and results when only the wording changes', () => {
    const id = passed();
    const before = store.get(id).item;
    const reworded = store.amend(
      id,
      {
        ...input,
        title: '摘要按时段送达（改名）',
        module: '邮件',
        purpose: '新的用途说明',
        impact: '新的影响',
        description: '改写',
      },
      'clarify wording',
    );
    expect(reworded).toMatchObject({ status: before.status, authorizedBy: 'owner', revision: sha });
    expect(reworded.acceptance).toEqual(before.acceptance);
  });
  it('reopens only a changed condition and asks for approval again, keeping the commit and other results', () => {
    const id = passed();
    const current = store.get(id).item.acceptance;
    const changed = [...current, { text: '新增：失败时重试一次；有测试', check: 'code' as const }];
    expect(() => store.amend(id, { ...input, acceptance: changed }, 'add retry')).toThrow('invalidateVerification');
    const amended = store.amend(id, { ...input, acceptance: changed }, 'add retry', { invalidateVerification: true });
    expect(amended).toMatchObject({ status: 'proposed', authorizedBy: null, revision: sha });
    expect(amended.acceptance.map((c) => [c.id, c.state])).toEqual([
      ['c1', 'met'],
      ['c2', 'open'],
      ['c3', 'open'],
      ['c4', 'open'],
    ]);
    expect(amended.acceptance[0].evidence).toEqual(current[0].evidence);
    const pending = store.design(id, { size: 'small', scope: ['src/'], plan: 'p', topic: 't' }, 'again');
    store.decideApproval(id, pending.approval!.id, 'approved', 'owner');
    expect(store.get(id).item).toMatchObject({ status: 'awaiting-verification', revision: sha });
    const review = claim(id, 'verification', 'reviewer2');
    expect(() => store.finish(review.id, { ...report, conditions: results([true]) })).toThrow('c4');
    const done = store.finish(review.id, {
      ...report,
      conditions: [{ id: 'c4', met: true, evidence: 'retry test passes' }],
    });
    expect(done.item.status).toBe('awaiting-integration');
  });
  it('carries results the change between targets did not affect, and requires the rest again', () => {
    const multi = { ...input, acceptance: ['code one', 'code two'] };
    const id = passedMulti(multi);
    store.setVerificationTarget(id, other, 'merged after another PR');
    const retargeted = store.get(id).item;
    expect(retargeted.status).toBe('awaiting-verification');
    expect(retargeted.acceptance.map((c) => c.state)).toEqual(['met', 'met']);
    const review = claim(id, 'verification', 'reviewer2');
    expect(() =>
      store.finish(review.id, {
        ...report,
        revision: other,
        conditions: [{ id: 'c1', met: true, evidence: 'x', carried: true }],
      }),
    ).toThrow('c1, c2');
    const closed = store.finish(review.id, {
      ...report,
      revision: other,
      conditions: [
        { id: 'c1', met: true, evidence: 'the diff only touches docs', carried: true },
        { id: 'c2', met: true, evidence: 'rechecked: tests pass on the merged commit' },
      ],
    });
    expect(closed.item.status).toBe('awaiting-integration');
    expect(closed.item.acceptance[0].evidence).toMatchObject({ revision: other, carriedFrom: sha });
    expect(closed.item.acceptance[1].evidence?.carriedFrom).toBeUndefined();
  });
  it('carries over only a result met on an earlier commit', () => {
    const id = implemented({ ...input, acceptance: ['code one'] });
    const review = claim(id, 'verification', 'reviewer');
    expect(() =>
      store.finish(review.id, { ...report, conditions: [{ id: 'c1', met: true, evidence: 'x', carried: true }] }),
    ).toThrow('earlier commit');
  });
  it('lets an explicit start rework submitted work, which next never offers', () => {
    const id = implemented();
    expect(store.eligible('implementation').map((item) => item.id)).not.toContain(id);
    expect(claim(id, 'implementation', 'impl2').status).toBe('running');
  });
  it('takes every code result again when the registered tests change', () => {
    const id = passed();
    const amended = store.amend(
      id,
      { ...input, acceptance: store.get(id).item.acceptance, testPaths: ['new.test.ts'] },
      'tests',
    );
    expect(amended.acceptance[0].state).toBe('open');
    expect(amended.status).toBe('awaiting-verification');
  });
  it('needs every code result again when a different design is approved', () => {
    const id = passed();
    store.transition(id, 'withdrawn', 'rethink', undefined, 'obsolete');
    store.transition(id, 'proposed', 'reopen with a new plan');
    const pending = store.design(id, { size: 'small', scope: ['web/'], plan: 'a different plan', topic: 't' }, 'new');
    expect(pending.acceptance[0].state).toBe('open');
    store.decideApproval(id, pending.approval!.id, 'approved', 'owner');
    expect(store.get(id).item.status).toBe('awaiting-verification');
    expect(() => store.complete(id, sha)).toThrow('awaiting-verification');
  });
  it('keeps condition results when only the dependencies change, but asks for approval again', () => {
    const id = passed();
    const dependency = store.create({ ...input, acceptance: ['dependency code'] });
    const current = store.get(id).item.acceptance;
    expect(() =>
      store.amend(id, { ...input, acceptance: current, dependencies: [dependency.id] }, 'depends on another'),
    ).toThrow('invalidateVerification');
    const amended = store.amend(id, { ...input, acceptance: current, dependencies: [dependency.id] }, 'depends', {
      invalidateVerification: true,
    });
    expect(amended).toMatchObject({ status: 'proposed', authorizedBy: null, revision: sha });
    expect(amended.acceptance).toEqual(current);
  });
  it('hands code results awaiting review on to the item that absorbs or receives them', () => {
    const id = passedMulti({ ...input, acceptance: ['code one', 'code two'] });
    store.setVerificationTarget(id, other, 'retarget');
    const receiver = ready({ ...input, acceptance: ['receiver code'] });
    store.transferCondition(id, { condition: 'c1', to: receiver, reason: 'continues there', by: 'agent' });
    store.absorb(id, { into: receiver, reason: 'same work', by: 'agent' });
    expect(store.get(receiver).item.acceptance.map((c) => [c.text, c.state])).toEqual([
      ['receiver code', 'open'],
      ['code one', 'open'],
      ['code two', 'open'],
    ]);
  });
  it('cannot carry a result that failed on a later target', () => {
    const id = passedMulti({ ...input, acceptance: ['code one', 'code two'] });
    store.setVerificationTarget(id, other, 'retarget');
    store.finish(claim(id, 'verification', 'reviewer2').id, {
      ...report,
      revision: other,
      conditions: [
        { id: 'c1', met: true, evidence: 'unaffected', carried: true },
        { id: 'c2', met: false, evidence: 'breaks on the merged commit' },
      ],
    });
    expect(store.get(id).item.acceptance[1].state).toBe('open');
    const third = 'd'.repeat(40);
    store.finish(claim(id, 'implementation', 'impl2').id, { ...report, revision: third });
    const review = claim(id, 'verification', 'reviewer3');
    expect(() =>
      store.finish(review.id, {
        ...report,
        revision: third,
        conditions: [
          { id: 'c1', met: true, evidence: 'unaffected', carried: true },
          { id: 'c2', met: true, evidence: 'carry the old pass', carried: true },
        ],
      }),
    ).toThrow('earlier commit');
  });
  function passedMulti(item: NewWorkItem) {
    const id = implemented(item);
    store.finish(claim(id, 'verification', 'reviewer').id, { ...report, conditions: results([true, true]) });
    return id;
  }
});

describe('condition model migration', () => {
  function legacy(item: Record<string, unknown>, executions: Record<string, unknown>[] = []) {
    const db = new Database(file);
    try {
      db.prepare('INSERT INTO work_items(id,payload) VALUES (?,?)').run(item.id, JSON.stringify(item));
      for (const execution of executions)
        db.prepare('INSERT INTO work_executions(id,item_id,status,payload) VALUES (?,?,?,?)').run(
          execution.id,
          item.id,
          execution.status,
          JSON.stringify(execution),
        );
    } finally {
      db.close();
    }
  }
  const base = {
    title: 't',
    kind: 'bug',
    module: 'm',
    purpose: 'p',
    impact: 'i',
    description: 'd',
    dependencies: [],
    sources: [],
    testPaths: [],
    priority: 0,
    reason: null,
    integratedRevision: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-02T00:00:00.000Z',
  };
  const pass = (itemId: string, evidence: string[]) => ({
    id: `${itemId}-review`,
    itemId,
    role: 'verification',
    agent: 'reviewer',
    session: 'claude-1789500000000-r',
    topic: 't',
    worktree: '/w',
    status: 'completed',
    startedAt: '2026-10-02T00:00:00.000Z',
    deadline: '2026-10-02T01:00:00.000Z',
    finishedAt: '2026-10-02T00:30:00.000Z',
    report: { ...report, verdict: 'pass', acceptanceEvidence: evidence },
    archive: { status: 'synced', reference: 'x', error: null },
    itemSnapshot: { verificationEpoch: 0 },
  });
  it('reads old records in the new shape and lists what a person must classify', () => {
    legacy(
      {
        ...base,
        id: 'DEV-observing',
        status: 'observing',
        acceptance: ['retry once', 'logs the cause'],
        authorizedBy: 'owner',
        revision: sha,
        verificationRevision: sha,
        observation: { until: '2026-10-09T00:00:00.000Z', criteria: ['no duplicate for a week'] },
      },
      [pass('DEV-observing', ['unit test shows one retry', '待部署后核对日志'])],
    );
    legacy({
      ...base,
      id: 'DEV-blocked',
      status: 'blocked',
      blockedFrom: 'ready',
      acceptance: ['a'],
      authorizedBy: 'owner',
      revision: null,
      reason: 'waiting for the user to pick a store',
    });
    legacy({
      ...base,
      id: 'DEV-merged',
      status: 'withdrawn',
      acceptance: ['a'],
      authorizedBy: null,
      revision: null,
      reason: '已并入 DEV-observing',
    });
    const read = store.get('DEV-observing').item;
    expect(read.status).toBe('awaiting-verification');
    expect(read.acceptance).toMatchObject([
      { id: 'c1', check: 'code', state: 'met', evidence: { text: 'unit test shows one retry', revision: sha } },
      { id: 'c2', check: 'code', state: 'open' },
      { id: 'c3', check: 'production', state: 'open', notBefore: '2026-10-09T00:00:00.000Z' },
    ]);
    expect(store.get('DEV-blocked').item).toMatchObject({
      status: 'ready',
      pause: { kind: 'waiting-external', reason: 'waiting for the user to pick a store' },
    });
    const plan = store.conditionMigration();
    expect(plan).toMatchObject({
      pending: 3,
      migratedAt: null,
      before: { observing: 1, blocked: 1, withdrawn: 1 },
      after: { 'awaiting-verification': 1, ready: 1, withdrawn: 1 },
    });
    expect(plan.flags.map((flag) => [flag.item, flag.kind, flag.condition ?? null])).toEqual([
      ['DEV-observing', 'pending-wording', 'c2'],
      ['DEV-observing', 'missing-via', 'c3'],
      ['DEV-blocked', 'paused-from-blocked', null],
      ['DEV-merged', 'absorption-candidate', null],
    ]);
  });
  it('applies the approved checklist and keeps ready records ready', () => {
    legacy(
      {
        ...base,
        id: 'DEV-observing',
        status: 'observing',
        acceptance: ['retry once', 'logs the cause'],
        authorizedBy: 'owner',
        revision: sha,
        verificationRevision: sha,
        observation: { until: '2026-10-09T00:00:00.000Z', criteria: ['no duplicate for a week'] },
      },
      [pass('DEV-observing', ['unit test shows one retry', '待用户确认日志读得懂'])],
    );
    legacy({
      ...base,
      id: 'DEV-merged',
      status: 'withdrawn',
      acceptance: ['a'],
      authorizedBy: null,
      revision: null,
      reason: '重复，见 DEV-observing',
    });
    legacy({ ...base, id: 'DEV-redesigned', status: 'ready', acceptance: ['a'], authorizedBy: 'owner', revision: sha });
    const failed = { ...pass('DEV-failed', []), report: { ...report, verdict: 'fail', remaining: ['flaky'] } };
    legacy(
      {
        ...base,
        id: 'DEV-failed',
        status: 'ready',
        acceptance: ['a'],
        authorizedBy: 'owner',
        revision: sha,
        verificationEpoch: 1,
      },
      [failed],
    );
    expect(store.get('DEV-redesigned').item).toMatchObject({ status: 'ready', revision: null });
    expect(store.get('DEV-failed').item).toMatchObject({ status: 'ready', revision: sha });
    expect(() =>
      store.conditionMigration({ conditions: [{ item: 'DEV-observing', condition: 'c1', as: 'user' }] }),
    ).toThrow('not on the checklist');
    expect(() => store.conditionMigration({ absorbed: [{ item: 'DEV-observing', into: 'DEV-merged' }] })).toThrow(
      'not an absorption candidate',
    );
    const decisions = {
      conditions: [{ item: 'DEV-observing', condition: 'c2', as: 'user' as const }],
      absorbed: [{ item: 'DEV-merged', into: 'DEV-observing' }],
    };
    const plan = store.conditionMigration(decisions);
    expect(plan.flags.map((flag) => flag.kind)).toEqual(['missing-via']);
    store.migrateConditions({ approvedBy: 'owner approved the checklist', decisions });
    expect(store.get('DEV-observing').item).toMatchObject({
      status: 'awaiting-integration',
      acceptance: [{ state: 'met' }, { check: 'user', state: 'open' }, { check: 'production', state: 'open' }],
    });
    expect(store.get('DEV-merged').item).toMatchObject({ status: 'absorbed', absorbedInto: 'DEV-observing' });
  });
  it('persists after a backup, keeps the last-change time and repeats as a no-op', () => {
    legacy({ ...base, id: 'DEV-old', status: 'proposed', acceptance: ['a'], authorizedBy: null, revision: null });
    const applied = store.migrateConditions({ approvedBy: 'owner after reviewing the rehearsal report' });
    expect(applied.backupPath && fs.existsSync(applied.backupPath)).toBe(true);
    expect(applied.migratedAt).not.toBeNull();
    const db = new Database(file, { readonly: true });
    try {
      const stored = JSON.parse(
        (db.prepare('SELECT payload FROM work_items WHERE id=?').get('DEV-old') as { payload: string }).payload,
      );
      expect(stored).toMatchObject({ updatedAt: base.updatedAt, acceptance: [{ id: 'c1', state: 'open' }] });
    } finally {
      db.close();
    }
    expect(store.get('DEV-old').history?.at(-1)?.reason).toBe('Condition model migration');
    expect(store.migrateConditions({ approvedBy: 'owner' })).toMatchObject({ pending: 0, backupPath: null });
  });
});

describe('user conditions are written for the user', () => {
  const base = { title: 't', kind: 'bug' as const, module: 'm', purpose: 'p', impact: 'i', description: 'd' };
  const user = (extra: object) => ['code', { text: '在手机上看一眼摘要是否按时段', check: 'user', ...extra }];
  const create = (acceptance: unknown[]) => store.create({ ...base, acceptance: acceptance as never });

  it('needs a short title and plain wording, and says what is wrong', () => {
    expect(() => create(user({}))).toThrow('needs a label');
    expect(() => create(user({ label: 'x'.repeat(31) }))).toThrow('at most 30');
    expect(() => create(user({ label: '检查 DEV-00000001' }))).toThrow('work item id');
    expect(() => create(user({ label: '看一眼', text: '运行 scripts/check.ts 再看' }))).toThrow('file path');
    expect(() => create(user({ label: '看一眼', text: '调用 GET /api/runtime-board/issues' }))).toThrow(
      'interface or command name',
    );
    expect(() => create(user({ label: '看一眼', text: '确认 c5 已满足' }))).toThrow('condition id');
    expect(() => create(user({ label: '看一眼', text: 'x'.repeat(201) }))).toThrow('at most 200');
    expect(() => create(['code', { text: 'a', check: 'code', label: 'b' }])).toThrow('label applies only');
    expect(create(user({ label: '摘要按时段' })).acceptance[1]).toMatchObject({ check: 'user', label: '摘要按时段' });
  });

  it('lets an older condition without a title be amended unchanged, but not rewritten without one', () => {
    const created = create(['code', { text: '旧条件', check: 'user', label: '临时' }]);
    const legacy = store.get(created.id).item;
    delete legacy.acceptance[1].label;
    legacy.acceptance[1].text = '旧条件 DEV-0001 c1';
    (store as unknown as { save(item: unknown): void }).save(legacy);
    const same = store.amend(
      created.id,
      { ...base, acceptance: ['code', { text: '旧条件 DEV-0001 c1', check: 'user' }] },
      'reword',
    );
    expect(same.acceptance[1]).toMatchObject({ id: 'c2', text: '旧条件 DEV-0001 c1' });
    expect(same.acceptance[1].label).toBeUndefined();
    expect(() =>
      store.amend(created.id, { ...base, acceptance: ['code', { text: '重写后的条件', check: 'user' }] }, 'reword'),
    ).toThrow('needs a label');
    const rewritten = store.amend(
      created.id,
      { ...base, acceptance: ['code', { text: '重写后的条件', check: 'user', label: '重写的标题' }] },
      'reword',
    );
    expect(rewritten.acceptance[1]).toMatchObject({ text: '重写后的条件', label: '重写的标题' });
  });
});
