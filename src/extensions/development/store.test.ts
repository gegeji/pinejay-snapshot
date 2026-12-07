import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { WorkStore } from './store.js';
import type { ExecutionReport, NewWorkItem } from './types.js';
import { productFailure } from '../../shared/i18n/product-errors.js';

const sha = 'a'.repeat(40);
const input: NewWorkItem = {
  title: '消息保存失败重试',
  kind: 'bug',
  module: '消息接收',
  purpose: '接收并保存用户消息',
  impact: '保存失败会漏掉消息',
  description: '在已确认数据库错误下重试',
  acceptance: ['故障注入后消息只处理一次'],
};
const report: ExecutionReport = {
  summary: '增加限定错误的重试',
  changes: ['接收流程增加重试'],
  evidence: ['故障注入通过'],
  remaining: [],
  revision: sha,
  usage: { inputTokens: 100, cachedTokens: null, outputTokens: 20 },
};
const production = {
  text: '部署后一天内没有重复投递',
  check: 'production' as const,
  via: '/api/runtime-board/events?kinds=delivery.duplicate',
};
let directory: string;
let store: WorkStore;
let issued: Map<string, string>;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'development-store-'));
  store = new WorkStore(path.join(directory, 'items.sqlite'));
  issued = new Map();
});
afterEach(() => {
  vi.useRealTimers();
  store.close();
  fs.rmSync(directory, { recursive: true, force: true });
});
function approve(id: string) {
  const item = store.get(id).item;
  const pending =
    item.approval?.status === 'pending'
      ? item
      : store.design(
          id,
          { size: 'small', scope: ['src/'], plan: 'retry failed saves', topic: 'fix-message' },
          'request review',
        );
  return store.decideApproval(id, pending.approval!.id, 'approved', 'owner');
}
function ready() {
  const item = store.create(input);
  approve(item.id);
  return item;
}
function session(agent: string): string {
  let id = issued.get(agent);
  if (!id) {
    id = `claude-1789500000000-s${issued.size}`;
    issued.set(agent, id);
    store.recordSession({ id, tool: 'claude', cwd: directory, branch: 'main' });
  }
  return id;
}
function claim(id: string, role: 'implementation' | 'verification' = 'implementation', agent: string = role) {
  return store.claim({ itemId: id, role, agent, session: session(agent), topic: 'fix-message', worktree: directory });
}

it('reads only possible approvals and integrations while still deriving their current stages', () => {
  const unrelated = store.create({ ...input, title: 'unrelated case' });
  const waiting = ready();
  const pending = store.create(input);
  store.design(
    pending.id,
    { size: 'small', scope: ['src/'], plan: 'retry failed saves', topic: 'fix-save' },
    'request',
  );
  const raw = new Database(path.join(directory, 'items.sqlite'));
  try {
    raw
      .prepare(
        `UPDATE work_items SET payload = json_set(payload, '$.status', 'ready', '$.revision', ?,
      '$.acceptance', json('[]')) WHERE id = ?`,
      )
      .run(sha, waiting.id);
  } finally {
    raw.close();
  }
  const all = store.list();
  const expected = all.filter((item) => item.status === 'awaiting-integration');
  expect(expected.map((item) => item.id)).toEqual([waiting.id]);
  const parse = vi.spyOn(JSON, 'parse');
  try {
    expect(store.list({ status: 'awaiting-integration' })).toEqual(expected);
    expect(store.approvals().map((item) => item.id)).toEqual([pending.id]);
    expect(parse.mock.calls.some(([payload]) => String(payload).includes(unrelated.id))).toBe(false);
  } finally {
    parse.mockRestore();
  }
});

describe('development items', () => {
  it('persists validated typed archive failures, rejects forged metadata, and clears it after success', () => {
    const item = ready();
    const run = claim(item.id);
    const failure = productFailure('development_report_archive_failed', {});
    store.markArchives([{ id: run.id, reference: null, error: 'external diagnostic', failure }]);
    expect(store.executions({ id: run.id })[0].archive).toMatchObject({ error: 'external diagnostic', failure });
    expect(() =>
      store.markArchives([
        {
          id: run.id,
          reference: null,
          error: 'raw',
          failure: { ...failure, code: 'internal_error' } as unknown as typeof failure,
        },
      ]),
    ).toThrow('Invalid archive ProductFailure');
    expect(store.executions({ id: run.id })[0].archive.failure).toEqual(failure);
    store.markArchives([{ id: run.id, reference: 'src_example', error: null }]);
    expect(store.executions({ id: run.id })[0].archive).toEqual({
      status: 'synced',
      reference: 'src_example',
      error: null,
    });
  });
  it('requires system-level description, acceptance and authorization', () => {
    expect(() => store.create({ ...input, purpose: '' })).toThrow('purpose');
    const item = store.create(input);
    expect(() => store.transition(item.id, 'ready', 'start')).toThrow('Website approval');
    expect(() => claim(item.id)).toThrow('eligible');
    expect(() => store.transition(item.id, 'done', 'skip')).toThrow('Cannot move');
  });
  it('has one running claimant across separate SQLite connections', () => {
    const item = ready();
    const other = new WorkStore(path.join(directory, 'items.sqlite'));
    try {
      claim(item.id);
      expect(() =>
        other.claim({
          itemId: item.id,
          role: 'implementation',
          agent: 'other',
          session: session('other'),
          topic: 'fix',
          worktree: directory,
        }),
      ).toThrow();
    } finally {
      other.close();
    }
  });
  it('does not schedule blocked dependencies', () => {
    const parent = ready();
    const child = store.create({ ...input, dependencies: [parent.id] });
    approve(child.id);
    expect(store.eligible('implementation').map((i) => i.id)).toEqual([parent.id]);
    expect(() => claim(child.id)).toThrow('eligible');
  });
  it('requires an independent reviewer and matching commit before completion', () => {
    const item = ready();
    const run = claim(item.id);
    store.finish(run.id, report);
    expect(() => claim(item.id, 'verification', 'implementation')).toThrow('independent');
    const review = claim(item.id, 'verification');
    expect(() =>
      store.finish(review.id, { ...report, revision: 'b'.repeat(40), verdict: 'pass', acceptanceEvidence: ['passed'] }),
    ).toThrow('revision');
    expect(() => store.finish(review.id, { ...report, verdict: 'pass', acceptanceEvidence: [] })).toThrow(
      'acceptanceEvidence',
    );
    expect(() => store.complete(item.id, sha)).toThrow('independent');
    store.finish(review.id, { ...report, verdict: 'pass', acceptanceEvidence: ['故障注入输出显示消息只处理一次'] });
    expect(() => store.complete(item.id, 'b'.repeat(40))).toThrow('integrated');
    expect(store.complete(item.id, sha).status).toBe('done');
    expect(store.get(item.id).executions).toHaveLength(2);
  });
  it('preserves failed reviews and queues a fresh implementation', () => {
    const item = ready();
    store.finish(claim(item.id).id, report);
    const review = claim(item.id, 'verification');
    store.finish(review.id, { ...report, verdict: 'fail', remaining: ['duplicate reply in failure test'] });
    expect(store.get(item.id).item.status).toBe('ready');
    expect(store.get(item.id).executions).toHaveLength(2);
    expect(claim(item.id, 'implementation', 'new-implementer').status).toBe('running');
  });
  it('retries a failed review on unchanged submitted work without a new implementation', () => {
    const item = ready();
    store.finish(claim(item.id).id, report);
    store.finish(claim(item.id, 'verification').id, { ...report, verdict: 'fail', remaining: ['service unavailable'] });
    expect(() => store.setVerificationTarget(item.id, 'b'.repeat(40), 'retry')).toThrow('submitted');
    expect(() => store.setVerificationTarget(item.id, sha, '')).toThrow('reason');
    store.setVerificationTarget(item.id, sha, 'test service is available again');
    expect(() => claim(item.id, 'verification', 'implementation')).toThrow('independent');
    store.finish(claim(item.id, 'verification').id, { ...report, verdict: 'pass', acceptanceEvidence: ['passed'] });
    expect(store.complete(item.id, sha).status).toBe('done');
    expect(store.get(item.id).executions.filter((e) => e.role === 'implementation')).toHaveLength(1);
  });
  it('reuses a valid pass only with matching integration trees and preserves the reviewed revision', () => {
    const item = ready();
    store.finish(claim(item.id).id, report);
    const integrated = 'b'.repeat(40);
    const proof = { reviewedRevision: sha, reviewedTree: 'c'.repeat(40), integratedTree: 'c'.repeat(40) };
    expect(() => store.complete(item.id, integrated, undefined, proof)).toThrow('independent');
    store.finish(claim(item.id, 'verification').id, { ...report, verdict: 'pass', acceptanceEvidence: ['passed'] });
    expect(() => store.complete(item.id, integrated, undefined, { ...proof, reviewedRevision: integrated })).toThrow(
      'tree',
    );
    expect(() => store.complete(item.id, integrated, undefined, { ...proof, integratedTree: 'd'.repeat(40) })).toThrow(
      'tree',
    );
    expect(store.complete(item.id, integrated, undefined, proof)).toMatchObject({
      status: 'done',
      verificationRevision: sha,
      integratedRevision: integrated,
      integrationVerification: { reviewedRevision: sha, tree: proof.reviewedTree },
    });
    expect(store.get(item.id).executions).toHaveLength(2);
  });
  it('submits pending acceptance work without treating it as an external blocker', () => {
    const item = ready();
    store.finish(claim(item.id).id, { ...report, remaining: ['runtime injection not run'] });
    expect(store.get(item.id).item.status).toBe('awaiting-verification');
    const verification = claim(item.id, 'verification');
    expect(() =>
      store.finish(verification.id, {
        ...report,
        verdict: 'pass',
        acceptanceEvidence: ['unit test'],
        remaining: ['runtime injection not run'],
      }),
    ).toThrow('no remaining work');
  });
  it('gives implementation 120 and verification 60 minutes unless the claim asks otherwise', () => {
    const item = ready();
    const start = Date.now();
    const implementation = claim(item.id);
    expect(Date.parse(implementation.deadline) - start).toBeGreaterThanOrEqual(120 * 60_000 - 1000);
    expect(Date.parse(implementation.deadline) - start).toBeLessThan(121 * 60_000);
    store.finish(implementation.id, report);
    const verification = claim(item.id, 'verification');
    expect(Date.parse(verification.deadline) - Date.parse(verification.startedAt)).toBe(60 * 60_000);
  });
  it.each([
    ['implementation', undefined, 120],
    ['verification', undefined, 60],
    ['verification', 17, 17],
  ] as const)('anchors the %s deadline to the recorded start with minutes=%s', (role, minutes, expected) => {
    const item = ready();
    if (role === 'verification') store.finish(claim(item.id).id, report);
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);
    using laterRead = vi.spyOn(Date, 'now').mockReturnValue(start + 1);
    const execution = store.claim({
      itemId: item.id,
      role,
      agent: role,
      session: session(role),
      topic: 'timing',
      worktree: directory,
      minutes,
    });
    expect(Date.parse(execution.deadline) - Date.parse(execution.startedAt)).toBe(expected * 60_000);
  });
  it('releases an expired claim and accepts the late report until someone claims again', () => {
    const item = ready();
    const execution = claim(item.id);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 121 * 60_000);
    expect(store.recoverExpired()).toEqual([execution.id]);
    const expired = store.get(item.id);
    expect(expired.item.status).toBe('ready');
    expect(expired.item.reason).toContain('report late');
    expect(expired.executions[0]).toMatchObject({ status: 'expired', report: null });
    expect(store.pendingReports()).toEqual([]);
    expect(store.recoverExpired()).toEqual([]);

    const late = store.finish(execution.id, report);
    expect(late.item).toMatchObject({ status: 'awaiting-verification', revision: sha });
    expect(late.item.reason).toContain('after the deadline');
    expect(late.executions[0]).toMatchObject({ status: 'completed', late: true });
    expect(store.pendingReports().map((pending) => pending.execution.id)).toEqual([execution.id]);
  });
  it('refuses a late report once the item has been claimed again', () => {
    const item = ready();
    const first = claim(item.id, 'implementation', 'first');
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 121 * 60_000);
    store.recoverExpired();
    const second = claim(item.id, 'implementation', 'second');
    expect(() => store.finish(first.id, report)).toThrow('claimed or moved on');
    expect(store.finish(second.id, report).item.status).toBe('awaiting-verification');
  });
  it('accepts an execution recorded with a token budget and ignores the budget', () => {
    const item = ready();
    const execution = claim(item.id);
    store.close();
    const db = new Database(path.join(directory, 'items.sqlite'));
    const row = db.prepare('SELECT payload FROM work_executions WHERE id=?').get(execution.id) as { payload: string };
    db.prepare('UPDATE work_executions SET payload=? WHERE id=?').run(
      JSON.stringify({ ...JSON.parse(row.payload), tokenBudget: 50 }),
      execution.id,
    );
    db.close();
    store = new WorkStore(path.join(directory, 'items.sqlite'));
    expect(store.get(item.id).executions[0]).toMatchObject({ id: execution.id, status: 'running', tokenBudget: 50 });
    const detail = store.finish(execution.id, {
      ...report,
      usage: { inputTokens: 900_000, cachedTokens: 4_000_000, outputTokens: 200_000 },
    });
    expect(detail.item).toMatchObject({ status: 'awaiting-verification', revision: sha });
    expect(detail.item.pause).toBeFalsy();
    expect(detail.executions[0].status).toBe('completed');
  });
  it("lets only the execution's own session extend it, within a day of the start", () => {
    const item = ready();
    const execution = claim(item.id, 'implementation', 'impl');
    expect(() =>
      store.extendExecution(execution.id, { minutes: 30, reason: 'tests are slow', session: session('other') }),
    ).toThrow('own session');
    const extended = store.extendExecution(execution.id, {
      minutes: 30,
      reason: 'tests are slow',
      session: session('impl'),
    });
    expect(Date.parse(extended.deadline) - Date.parse(execution.deadline)).toBe(30 * 60_000);
    expect(extended.extensions).toEqual([
      expect.objectContaining({ from: execution.deadline, to: extended.deadline, reason: 'tests are slow' }),
    ]);
    for (let i = 0; i < 5; i++)
      store.extendExecution(execution.id, { minutes: 240, reason: 'long run', session: session('impl') });
    expect(() =>
      store.extendExecution(execution.id, { minutes: 240, reason: 'long run', session: session('impl') }),
    ).toThrow('24 hours');
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(store.get(item.id).executions[0].deadline) + 1);
    store.recoverExpired();
    expect(() =>
      store.extendExecution(execution.id, { minutes: 30, reason: 'too late', session: session('impl') }),
    ).toThrow('running');
  });
  it('retracts a report the item rests on and returns the item to the step before it', () => {
    const item = ready();
    const implementation = claim(item.id);
    expect(() => store.retractExecution(implementation.id, { reason: 'wrong', by: 'impl' })).toThrow('Finish');
    store.finish(implementation.id, report);
    const retracted = store.retractExecution(implementation.id, { reason: 'reported the wrong commit', by: 'impl' });
    expect(retracted.item).toMatchObject({ status: 'ready', revision: null, verificationRevision: null });
    expect(retracted.executions[0].retraction).toMatchObject({ reason: 'reported the wrong commit', by: 'impl' });
    expect(retracted.executions[0].report?.revision).toBe(sha);
    expect(() => store.retractExecution(implementation.id, { reason: 'again', by: 'impl' })).toThrow('already');

    store.finish(claim(item.id, 'implementation', 'impl2').id, report);
    const pass = claim(item.id, 'verification', 'reviewer');
    store.finish(pass.id, { ...report, verdict: 'pass', acceptanceEvidence: ['passed'] });
    expect(store.retractExecution(pass.id, { reason: 'checked the wrong checkout', by: 'reviewer' }).item.status).toBe(
      'awaiting-verification',
    );
    expect(() => store.complete(item.id, sha)).toThrow('independent');

    const fail = claim(item.id, 'verification', 'reviewer2');
    store.finish(fail.id, { ...report, verdict: 'fail', remaining: ['flaky'] });
    expect(store.get(item.id).item.status).toBe('ready');
    expect(
      store.retractExecution(fail.id, { reason: 'the failure was environmental', by: 'reviewer2' }).item.status,
    ).toBe('awaiting-verification');
  });
  it('keeps reported usage without letting its size pause the item', () => {
    const item = ready();
    const execution = claim(item.id);
    const usage = { inputTokens: 600_000, cachedTokens: 5_000_000, outputTokens: 100_000 };
    store.finish(execution.id, { ...report, usage });
    expect(store.get(item.id).item).toMatchObject({ status: 'awaiting-verification', revision: sha });
    expect(store.get(item.id).item.pause).toBeFalsy();
    expect(store.executions()[0].report).toMatchObject({ evidence: report.evidence, usage });
  });
  it('only claims with a session ID that session-start issued', () => {
    const item = ready();
    const forged = {
      itemId: item.id,
      role: 'implementation' as const,
      agent: 'impl',
      topic: 'fix',
      worktree: directory,
    };
    expect(() => store.claim({ ...forged, session: 'relation-audit-livelock' })).toThrow('not issued by session-start');
    expect(() => store.claim({ ...forged, session: 'claude-1789500000000-unknown' })).toThrow('not issued');
    expect(() =>
      store.recordSession({ id: 'relation-audit-livelock', tool: 'claude', cwd: directory, branch: 'main' }),
    ).toThrow('Malformed');
    const first = store.recordSession({
      id: 'claude-1789500000000-abc123',
      tool: 'claude',
      cwd: directory,
      branch: 'main',
    });
    expect(store.recordSession({ id: first.id, tool: 'claude', cwd: '/elsewhere', branch: 'x' })).toEqual(first);
    expect(store.claim({ ...forged, session: first.id }).status).toBe('running');
  });
  it('corrects execution identity by appending, and checks independence against every recorded value', () => {
    const item = ready();
    const run = claim(item.id);
    const correction = {
      field: 'session' as const,
      value: session('real'),
      reason: '领取时填错',
      correctedBy: 'owner',
    };
    expect(() => store.correctExecution(run.id, correction)).toThrow('Finish or recover');
    store.finish(run.id, report);
    store.markArchives([{ id: run.id, reference: 'src_1', error: null }]);
    expect(() => store.correctExecution(run.id, { ...correction, value: 'relation-audit-livelock' })).toThrow(
      'Malformed',
    );
    expect(() => store.correctExecution(run.id, { ...correction, reason: '' })).toThrow('reason');
    const corrected = store.correctExecution(run.id, correction);
    expect(corrected.session).toBe(session('implementation'));
    expect(corrected.corrections).toEqual([
      expect.objectContaining({
        field: 'session',
        from: session('implementation'),
        to: session('real'),
        correctedBy: 'owner',
      }),
    ]);
    expect(corrected.archive).toMatchObject({ status: 'pending', reference: 'src_1' });
    expect(() => store.correctExecution(run.id, correction)).toThrow('already reads');
    expect(() =>
      store.claim({
        itemId: item.id,
        role: 'verification',
        agent: 'reviewer',
        session: session('real'),
        topic: 'fix',
        worktree: directory,
      }),
    ).toThrow('independent');
    expect(claim(item.id, 'verification', 'reviewer').status).toBe('running');
  });
  it('does not let a later correction make the verifier the implementer', () => {
    const item = ready();
    const run = claim(item.id);
    store.finish(run.id, report);
    const review = claim(item.id, 'verification', 'reviewer');
    store.finish(review.id, { ...report, verdict: 'pass', acceptanceEvidence: ['故障注入输出显示消息只处理一次'] });
    const toImplementer = { reason: '事后发现', correctedBy: 'owner' };
    expect(() =>
      store.correctExecution(review.id, { ...toImplementer, field: 'session', value: session('implementation') }),
    ).toThrow('same identity');
    expect(() =>
      store.correctExecution(review.id, { ...toImplementer, field: 'agent', value: 'implementation' }),
    ).toThrow('same identity');
    expect(() =>
      store.correctExecution(run.id, { ...toImplementer, field: 'session', value: session('reviewer') }),
    ).toThrow('same identity');
    expect(store.get(item.id).executions.every((e) => !e.corrections)).toBe(true);
    const raw = (store as unknown as { db: import('better-sqlite3').Database }).db;
    const stored = store.get(item.id).executions.find((e) => e.id === review.id)!;
    const overlap = { field: 'agent', from: 'reviewer', to: 'implementation', reason: 'x', correctedBy: 'x', at: 'x' };
    raw
      .prepare('UPDATE work_executions SET payload=? WHERE id=?')
      .run(JSON.stringify({ ...stored, corrections: [overlap] }), review.id);
    expect(() => store.complete(item.id, sha)).toThrow('independent');
  });
  it('still allows unrelated corrections when a failed reviewer later implements the fix', () => {
    const item = ready();
    store.finish(claim(item.id, 'implementation', 'first').id, report);
    const failedReview = claim(item.id, 'verification', 'fixer');
    store.finish(failedReview.id, { ...report, verdict: 'fail', remaining: ['重复回复'] });
    const fix = store.claim({
      itemId: item.id,
      role: 'implementation',
      agent: 'fixer',
      session: session('fixer-second-session'),
      topic: 'fix',
      worktree: directory,
    });
    store.finish(fix.id, report);
    const review = claim(item.id, 'verification', 'final-reviewer');
    store.finish(review.id, { ...report, verdict: 'pass', acceptanceEvidence: ['故障注入输出显示消息只处理一次'] });
    const note = { field: 'session' as const, reason: '领取时填错', correctedBy: 'owner' };
    expect(store.correctExecution(fix.id, { ...note, value: session('fix-real') }).corrections).toHaveLength(1);
    expect(
      store.correctExecution(failedReview.id, { ...note, value: session('review-real') }).corrections,
    ).toHaveLength(1);
    expect(() => store.correctExecution(review.id, { ...note, value: session('fix-real') })).toThrow('same identity');
    expect(store.complete(item.id, sha).status).toBe('done');
  });
  it('withdraws with history and requires authorization after reopening', () => {
    const item = ready();
    store.transition(item.id, 'withdrawn', '需求已被替代');
    expect(store.eligible('implementation')).toHaveLength(0);
    store.transition(item.id, 'proposed', '重新讨论');
    expect(store.get(item.id).history?.some((event) => event.reason === '需求已被替代')).toBe(true);
    expect(() => store.transition(item.id, 'ready', 'resume')).toThrow('Website approval');
  });
  it('does not overwrite manually triaged imported items on a second import', () => {
    const item = store.importItem({ ...input, id: 'KFT-46' });
    approve(item.id);
    expect(store.importItem({ ...input, id: 'KFT-46' }).status).toBe('ready');
    expect(store.isMigrated()).toBe(false);
    store.markMigrated();
    expect(store.isMigrated()).toBe(true);
  });
  it('amends an imported design without losing identity and rejects dependency cycles', () => {
    const item = store.create({ ...input, id: 'WF-old' });
    store.transition(item.id, 'designed', '初稿');
    expect(
      store
        .amend(item.id, { ...input, acceptance: ['真实运行确认'], sources: ['docs/design/new.md'] }, '补全验收')
        .acceptance.map((condition) => condition.text),
    ).toEqual(['真实运行确认']);
    expect(store.get(item.id).item.status).toBe('proposed');
    const child = store.create({ ...input, dependencies: [item.id] });
    expect(() => store.amend(item.id, { ...input, dependencies: [child.id] }, 'cycle')).toThrow('cycle');
    expect(store.list()).toHaveLength(2);
  });
  it('records small and large designs with authorization and still requires independent verification', () => {
    const item = store.create(input);
    expect(() =>
      store.design(
        item.id,
        { size: 'large', scope: ['src/messages.ts'], plan: 'just fix it', topic: 'fix' },
        'request review',
      ),
    ).toThrow('docs/proposals');
    expect(() =>
      store.design(
        item.id,
        { size: 'large', scope: ['src/messages.ts'], plan: 'docs/design/message-retry.md', topic: 'fix' },
        'request review',
      ),
    ).toThrow('docs/proposals');
    const design = {
      size: 'small' as const,
      scope: ['src/messages.ts'],
      plan: 'Retry the known database error',
      topic: 'fix',
    };
    expect(store.design(item.id, design, 'request review')).toMatchObject({
      status: 'designed',
      design,
      authorizedBy: null,
    });
    approve(item.id);
    store.finish(claim(item.id).id, report);
    expect(() => store.complete(item.id, sha)).toThrow('independent');
    expect(() => claim(item.id, 'verification', 'implementation')).toThrow('independent');
    const large = store.create(input);
    expect(
      store.design(
        large.id,
        { ...design, size: 'large', plan: 'docs/proposals/message-retry.md', planContent: 'retry saves' },
        'request review',
      ).status,
    ).toBe('designed');
  });
  it('requires a new independent pass after retargeting, even when retargeting back to the same commit', () => {
    const item = ready();
    store.finish(claim(item.id).id, report);
    store.finish(claim(item.id, 'verification').id, { ...report, verdict: 'pass', acceptanceEvidence: ['passed'] });
    const integrated = 'b'.repeat(40);
    store.setVerificationTarget(item.id, integrated, 'cherry-picked into main');
    expect(() => store.complete(item.id, integrated)).toThrow('independent');
    const review = claim(item.id, 'verification', 'integrated-reviewer');
    expect(() => store.setVerificationTarget(item.id, sha, 'another target')).toThrow('running');
    expect(() => store.finish(review.id, { ...report, verdict: 'pass', acceptanceEvidence: ['passed'] })).toThrow(
      'target',
    );
    store.finish(review.id, {
      ...report,
      revision: integrated,
      verdict: 'pass',
      acceptanceEvidence: ['integrated checks passed'],
    });
    store.setVerificationTarget(item.id, integrated, 'invalidate stale acceptance');
    expect(() => store.complete(item.id, integrated)).toThrow('independent');
    store.finish(claim(item.id, 'verification', 'fresh-reviewer').id, {
      ...report,
      revision: integrated,
      verdict: 'pass',
      acceptanceEvidence: ['fresh checks passed'],
    });
    expect(store.complete(item.id, integrated)).toMatchObject({
      status: 'done',
      revision: sha,
      integratedRevision: integrated,
    });
  });
  it('pauses and unpauses implementation and verification without losing the implementation commit', () => {
    const item = ready();
    const implementation = claim(item.id);
    expect(
      store.pause(item.id, { kind: 'waiting-external', reason: 'external service unavailable', by: 'impl' }),
    ).toMatchObject({ status: 'ready', pause: { kind: 'waiting-external', reason: 'external service unavailable' } });
    expect(store.get(item.id).executions[0]).toMatchObject({
      status: 'blocked',
      report: { summary: 'external service unavailable' },
    });
    expect(() => store.finish(implementation.id, report)).toThrow('no longer running');
    expect(() => claim(item.id)).toThrow('eligible');
    expect(() => store.pause(item.id, { kind: 'waiting-user', reason: 'again', by: 'impl' })).toThrow('already paused');
    expect(store.unpause(item.id, 'service recovered')).toMatchObject({ status: 'ready' });
    store.finish(claim(item.id).id, report);
    store.pause(item.id, { kind: 'waiting-user', reason: 'which store to use', by: 'impl' });
    expect(store.unpause(item.id, 'user decided')).toMatchObject({ status: 'awaiting-verification', revision: sha });
    claim(item.id, 'verification');
    const fixture = store.create(input);
    expect(() =>
      store.pause(item.id, { kind: 'waiting-item', reason: 'needs the fixture', by: 'reviewer', item: item.id }),
    ).toThrow('itself');
    expect(
      store.pause(item.id, { kind: 'waiting-item', reason: 'needs the fixture', by: 'reviewer', item: fixture.id }),
    ).toMatchObject({ status: 'awaiting-verification', revision: sha, pause: { item: fixture.id } });
    store.unpause(item.id, 'fixture landed');
    expect(claim(item.id, 'verification', 'replacement-verifier').status).toBe('running');
  });
  it('never lets a retracted implementation become a verification target again, even after a failed review', () => {
    const item = ready();
    const implementation = claim(item.id);
    store.finish(implementation.id, report);
    store.finish(claim(item.id, 'verification', 'reviewer').id, { ...report, verdict: 'fail', remaining: ['bug'] });
    expect(store.get(item.id).item).toMatchObject({ status: 'ready', revision: sha });
    const retracted = store.retractExecution(implementation.id, { reason: 'reported the wrong commit', by: 'impl' });
    expect(retracted.item).toMatchObject({ status: 'ready', revision: null, verificationRevision: null });
    expect(() => store.setVerificationTarget(item.id, sha, 'retry the same commit')).toThrow();
    expect(store.eligible('verification').map((eligible) => eligible.id)).not.toContain(item.id);

    store.finish(claim(item.id, 'implementation', 'impl2').id, report);
    expect(store.get(item.id).item).toMatchObject({ status: 'awaiting-verification', revision: sha });
  });
  it('clears a retracted implementation from a paused item, which stays paused in ready', () => {
    const item = ready();
    const implementation = claim(item.id);
    store.finish(implementation.id, report);
    store.pause(item.id, { kind: 'waiting-user', reason: 'waiting for a decision', by: 'impl' });
    const retracted = store.retractExecution(implementation.id, { reason: 'reported the wrong commit', by: 'impl' });
    expect(retracted.item).toMatchObject({ status: 'ready', revision: null, pause: { kind: 'waiting-user' } });
    expect(store.unpause(item.id, 'decided')).toMatchObject({ status: 'ready', revision: null });
  });
  it('marks a retracted report without reopening closed items or approving unapproved ones', () => {
    const done = ready();
    const doneImplementation = claim(done.id, 'implementation', 'impl-done');
    store.finish(doneImplementation.id, report);
    store.finish(claim(done.id, 'verification', 'reviewer-done').id, {
      ...report,
      verdict: 'pass',
      acceptanceEvidence: ['passed'],
    });
    store.complete(done.id, sha);
    const closed = store.retractExecution(doneImplementation.id, { reason: 'wrong commit', by: 'impl' });
    expect(closed.item).toMatchObject({ status: 'done', revision: sha, integratedRevision: sha });
    expect(closed.executions[0].retraction?.reason).toBe('wrong commit');

    const proposed = ready();
    const proposedImplementation = claim(proposed.id, 'implementation', 'impl-proposed');
    store.finish(proposedImplementation.id, report);
    store.amend(proposed.id, { ...input, acceptance: ['changed'] }, 'new scope', { invalidateVerification: true });
    expect(store.get(proposed.id).item).toMatchObject({ status: 'proposed', authorizedBy: null, revision: sha });
    const unapproved = store.retractExecution(proposedImplementation.id, { reason: 'wrong commit', by: 'impl' });
    expect(unapproved.item).toMatchObject({ status: 'proposed', authorizedBy: null, revision: null });

    const withdrawn = ready();
    const withdrawnImplementation = claim(withdrawn.id, 'implementation', 'impl-withdrawn');
    store.finish(withdrawnImplementation.id, report);
    store.transition(withdrawn.id, 'withdrawn', 'superseded');
    const kept = store.retractExecution(withdrawnImplementation.id, { reason: 'wrong commit', by: 'impl' });
    expect(kept.item).toMatchObject({ status: 'withdrawn', revision: sha });
  });
  it('returns an expired verification to awaiting verification without blocking the item', () => {
    const item = ready();
    store.finish(claim(item.id).id, report);
    claim(item.id, 'verification');
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 61 * 60_000);
    expect(store.recoverExpired()).toHaveLength(1);
    expect(store.get(item.id).item).toMatchObject({ status: 'awaiting-verification', revision: sha });
    expect(store.eligible('verification').map((eligible) => eligible.id)).toEqual([item.id]);
  });
  it('preserves metadata edits but invalidates explicitly revised acceptance', () => {
    const item = ready();
    store.finish(claim(item.id).id, report);
    store.finish(claim(item.id, 'verification').id, { ...report, verdict: 'pass', acceptanceEvidence: ['passed'] });
    expect(store.amend(item.id, { ...input, sources: ['docs/design/retry.md'] }, 'add source')).toMatchObject({
      status: 'awaiting-integration',
      authorizedBy: 'owner',
      revision: sha,
    });
    const changed = { ...input, acceptance: ['new acceptance requirement'] };
    expect(() => store.amend(item.id, changed, 'new scope')).toThrow('invalidateVerification');
    expect(store.amend(item.id, changed, 'new scope', { invalidateVerification: true })).toMatchObject({
      status: 'proposed',
      authorizedBy: null,
    });
    expect(() => store.complete(item.id, sha)).toThrow('independent');
    approve(item.id);
    claim(item.id);
    expect(() => store.amend(item.id, changed, 'cannot edit running scope', { invalidateVerification: true })).toThrow(
      'running',
    );
  });
  it('corrects test paths by reopening code conditions only, keeping design, implementation and production results', () => {
    const user = { text: '在自己手机上看一次重试提示', check: 'user' as const, label: '看重试提示' };
    const item = store.create({
      ...input,
      acceptance: [input.acceptance[0], production, user],
      testPaths: ['missing.test.ts'],
    });
    const design = { size: 'small' as const, scope: ['src/'], plan: 'retry failed saves', topic: 'fix-message' };
    store.design(item.id, design, 'request review');
    approve(item.id);
    store.finish(claim(item.id).id, report);
    store.finish(claim(item.id, 'verification').id, { ...report, verdict: 'pass', acceptanceEvidence: ['passed'] });
    store.complete(item.id, sha);
    store.recordCondition(item.id, { condition: 'c2', evidence: 'no duplicate in 24h', by: 'host-a' });
    const before = store.get(item.id).item;
    expect(before.status).toBe('follow-up');
    const amended = store.amend(
      item.id,
      { ...input, acceptance: before.acceptance, testPaths: ['actual.test.ts'] },
      'correct test path',
    );
    expect(amended).toMatchObject({
      status: 'awaiting-verification',
      authorizedBy: 'owner',
      design,
      revision: sha,
      testPaths: ['actual.test.ts'],
      verificationEpoch: before.verificationEpoch! + 1,
      integratedRevision: null,
    });
    expect(amended.acceptance.map((c) => c.state)).toEqual(['open', 'met', 'open']);
    expect(() => store.complete(item.id, sha)).toThrow();
    expect(claim(item.id, 'verification', 'new-verifier').status).toBe('running');
  });
  it('keeps a pause and the authorization when correcting test paths', () => {
    const item = ready();
    store.finish(claim(item.id).id, report);
    claim(item.id, 'verification');
    store.pause(item.id, { kind: 'waiting-external', reason: 'test environment unavailable', by: 'reviewer' });
    const amended = store.amend(item.id, { ...input, testPaths: ['actual.test.ts'] }, 'correct test path');
    expect(amended).toMatchObject({
      status: 'awaiting-verification',
      authorizedBy: 'owner',
      revision: sha,
      pause: { kind: 'waiting-external' },
    });
    expect(store.unpause(item.id, 'environment recovered').status).toBe('awaiting-verification');
  });
  it('records a production condition only after the code pass, through its interface and once it is due', () => {
    const notBefore = new Date(Date.now() + 60_000).toISOString();
    const item = store.create({ ...input, acceptance: [input.acceptance[0], { ...production, notBefore }] });
    approve(item.id);
    store.finish(claim(item.id).id, report);
    const record = { condition: 'c2', evidence: 'no duplicate delivery', by: 'host-a' };
    expect(() => store.recordCondition(item.id, record)).toThrow('integrated');
    expect(() => store.recordCondition(item.id, { ...record, condition: 'c1' })).toThrow('independent verifier');
    store.finish(claim(item.id, 'verification').id, { ...report, verdict: 'pass', acceptanceEvidence: ['passed'] });
    expect(store.get(item.id).item.status).toBe('awaiting-integration');
    expect(() => store.recordCondition(item.id, record)).toThrow('integrated');
    expect(store.complete(item.id, sha).status).toBe('follow-up');
    expect(() => store.recordCondition(item.id, record)).toThrow('before');
    const child = store.create({ ...input, dependencies: [item.id] });
    approve(child.id);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 61_000);
    expect(store.eligible('implementation')).toHaveLength(0);
    expect(() => store.recordCondition(item.id, { ...record, via: '/api/other' })).toThrow('checked through');
    const recorded = store.recordCondition(item.id, record);
    expect(recorded.status).toBe('done');
    expect(recorded.acceptance[1]).toMatchObject({
      state: 'met',
      evidence: { text: 'no duplicate delivery', by: 'host-a', via: production.via, revision: null },
    });
    expect(store.complete(item.id, sha).status).toBe('done');
    expect(store.eligible('implementation').map((entry) => entry.id)).toEqual([child.id]);
  });
  it('defers a triaged item with a reason, and takes it back to triage, to withdrawal or straight to design', () => {
    const item = store.create(input);
    expect(() => store.transition(item.id, 'deferred', '')).toThrow('reason');
    expect(() => store.transition(item.id, 'deferred', 'later', undefined, undefined, 'soon')).toThrow('ISO date');
    expect(() => store.transition(item.id, 'withdrawn', 'x', undefined, 'abandoned', '2027-01-04')).toThrow(
      'only to deferred',
    );
    const deferred = store.transition(item.id, 'deferred', 'after the panel work', undefined, undefined, '2027-01-04');
    expect(deferred).toMatchObject({
      status: 'deferred',
      authorizedBy: null,
      deferral: { reason: 'after the panel work', revisitAt: '2027-01-04T00:00:00.000Z' },
    });
    expect(store.get(item.id).item.status).toBe('deferred');
    expect(store.eligible('implementation')).toHaveLength(0);
    expect(() => store.transition(item.id, 'ready', 'go')).toThrow('Cannot move deferred to ready');
    const back = store.transition(item.id, 'proposed', 'look again now');
    expect(back.status).toBe('proposed');
    expect(back.deferral).toBeUndefined();
    store.transition(item.id, 'deferred', 'still later');
    expect(store.transition(item.id, 'withdrawn', 'no longer wanted', undefined, 'abandoned').status).toBe('withdrawn');

    const other = store.create({ ...input, title: '另一条' });
    store.transition(other.id, 'deferred', 'after the panel work');
    const designed = store.design(
      other.id,
      { size: 'small', scope: ['src/'], plan: 'retry failed saves', topic: 'fix-message' },
      'the owner assigned it',
      '做这个',
    );
    expect(designed).toMatchObject({ status: 'ready', authorizedBy: '做这个' });
    expect(designed.deferral).toBeUndefined();
  });
  it('pauses for the user at the second failed review under one design, in the same write', () => {
    const item = ready();
    store.finish(claim(item.id).id, report);
    store.finish(claim(item.id, 'verification', 'reviewer-1').id, { ...report, verdict: 'fail', remaining: ['x'] });
    expect(store.get(item.id).item.pause).toBeUndefined();
    store.finish(claim(item.id, 'implementation', 'implementation').id, report);
    const second = store.finish(claim(item.id, 'verification', 'reviewer-2').id, {
      ...report,
      verdict: 'fail',
      remaining: ['y'],
    });
    expect(second.item).toMatchObject({
      status: 'ready',
      pause: { kind: 'waiting-user', reason: '两轮验收未通过，等用户重新定范围' },
    });
    expect(store.eligible('implementation')).toHaveLength(0);
    expect(() => claim(item.id, 'implementation', 'implementation')).toThrow('not eligible');
    store.unpause(item.id, 'the owner narrowed the scope');
    store.design(
      item.id,
      { size: 'small', scope: ['src/'], plan: 'retry only database errors', topic: 'fix-message' },
      'narrowed',
      '只修数据库错误',
    );
    store.finish(claim(item.id).id, report);
    const third = store.finish(claim(item.id, 'verification', 'reviewer-3').id, {
      ...report,
      verdict: 'fail',
      remaining: ['z'],
    });
    expect(third.item.pause).toBeUndefined();
  });
  it('closes a large item whose proposal is still present and used by no other item, and records it', () => {
    const item = store.create(input);
    store.design(
      item.id,
      {
        size: 'large',
        scope: ['src/'],
        plan: 'docs/proposals/retry.md#plan',
        topic: 'fix-message',
        brief: 'retry saves',
        planContent: '# retry',
      },
      'plan',
      '做重试',
    );
    store.finish(claim(item.id).id, report);
    store.finish(claim(item.id, 'verification').id, { ...report, verdict: 'pass', acceptanceEvidence: ['passed'] });
    expect(store.complete(item.id, sha, undefined, null, { path: 'docs/proposals/retry.md' })).toMatchObject({
      status: 'done',
      proposalRetained: { path: 'docs/proposals/retry.md', referencedBy: [] },
    });
  });
  it('requires new implementation and verification when the problem reappears', () => {
    const item = store.create({ ...input, acceptance: [input.acceptance[0], production] });
    approve(item.id);
    store.finish(claim(item.id).id, report);
    store.finish(claim(item.id, 'verification').id, { ...report, verdict: 'pass', acceptanceEvidence: ['passed'] });
    const back = store.transition(item.id, 'ready', 'duplicate reproduced');
    expect(back).toMatchObject({ status: 'ready', revision: null });
    expect(back.acceptance.map((c) => c.state)).toEqual(['open', 'open']);
    expect(() => store.complete(item.id, sha)).toThrow('independent');
    expect(() => claim(item.id, 'verification')).toThrow('eligible');
  });
  it('keeps follow-up findings separate from acceptance requirements', () => {
    const item = ready();
    store.finish(claim(item.id).id, { ...report, followUps: ['unrelated log duplication'] });
    store.finish(claim(item.id, 'verification').id, {
      ...report,
      followUps: ['unrelated log duplication'],
      verdict: 'pass',
      acceptanceEvidence: ['passed'],
    });
    expect(store.complete(item.id, sha).status).toBe('done');
  });
  it('verifies and closes legacy records without new optional fields or execution snapshots', () => {
    const item = ready();
    store.finish(claim(item.id).id, report);
    const legacy = store.get(item.id).item;
    legacy.status = 'verifying';
    delete legacy.verificationEpoch;
    delete legacy.verificationRevision;
    const db = new Database(path.join(directory, 'items.sqlite'));
    try {
      db.prepare('UPDATE work_items SET payload=? WHERE id=?').run(JSON.stringify(legacy), item.id);
    } finally {
      db.close();
    }
    expect(store.eligible('verification').map((entry) => entry.id)).toEqual([item.id]);
    const review = claim(item.id, 'verification');
    store.finish(review.id, { ...report, verdict: 'pass', acceptanceEvidence: ['legacy acceptance checked'] });
    const oldExecution = store.get(item.id).executions.at(-1)!;
    delete oldExecution.itemSnapshot;
    const oldDb = new Database(path.join(directory, 'items.sqlite'));
    try {
      oldDb.prepare('UPDATE work_executions SET payload=? WHERE id=?').run(JSON.stringify(oldExecution), review.id);
    } finally {
      oldDb.close();
    }
    expect(store.complete(item.id, sha).status).toBe('done');
  });
  it('deduplicates only an explicit active key while preserving authorization, scope and identity', () => {
    const original = store.create({
      ...input,
      id: 'DEV-first',
      deduplicationKey: 'failure:message-retry',
      sources: ['first'],
    });
    approve(original.id);
    const duplicate = store.create({
      ...input,
      title: 'Repeated observation',
      acceptance: ['different text'],
      deduplicationKey: 'failure:message-retry',
      sources: ['first', 'second'],
    });
    expect(duplicate).toMatchObject({
      id: original.id,
      status: 'ready',
      authorizedBy: 'owner',
      sources: ['first', 'second'],
    });
    expect(duplicate.acceptance.map((condition) => condition.text)).toEqual(input.acceptance);
    expect(duplicate.reason).toContain('Duplicate report');
    expect(() => store.create({ ...input, id: original.id, deduplicationKey: 'failure:message-retry' })).toThrow(
      'already exists',
    );
    expect(store.create({ ...input, deduplicationKey: 'other-failure' }).id).not.toBe(original.id);
    store.transition(original.id, 'withdrawn', 'duplicate record no longer actionable');
    expect(store.create({ ...input, deduplicationKey: 'failure:message-retry' }).id).not.toBe(original.id);
    const completed = store.create({ ...input, deduplicationKey: 'completed-failure' });
    approve(completed.id);
    store.finish(claim(completed.id).id, report);
    store.finish(claim(completed.id, 'verification').id, {
      ...report,
      verdict: 'pass',
      acceptanceEvidence: ['passed'],
    });
    store.complete(completed.id, sha);
    expect(store.create({ ...input, deduplicationKey: 'completed-failure' }).id).not.toBe(completed.id);
  });
});
