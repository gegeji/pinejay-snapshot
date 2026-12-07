import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  boardStage,
  openStages,
  plannedStage,
  plannedStages,
  stageMatrix,
  statusStage,
  type MainMatch,
  type TriageDecision,
} from './stages.js';
import { itemStatuses } from './types.js';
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
let store: WorkStore;
let sessions = 0;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'development-stages-'));
  store = new WorkStore(path.join(directory, 'items.sqlite'));
});
afterEach(() => {
  store.close();
  fs.rmSync(directory, { recursive: true, force: true });
});
function authorized(item: NewWorkItem = input) {
  const created = store.create(item);
  store.design(created.id, { size: 'small', brief: 'b', scope: ['src/'], plan: 'p', topic: 't' }, 'r', '修吧');
  return created.id;
}
function claim(id: string, role: 'implementation' | 'verification', agent: string) {
  const session = `claude-1789500000000-s${(sessions += 1)}`;
  store.recordSession({ id: session, tool: 'claude', cwd: directory, branch: 'main' });
  return store.claim({ itemId: id, role, agent, session, topic: 't', worktree: directory });
}
function implemented(item: NewWorkItem = input) {
  const id = authorized(item);
  store.finish(claim(id, 'implementation', 'impl').id, report);
  return id;
}
function verified(met: boolean, item: NewWorkItem = input) {
  const id = implemented(item);
  store.finish(claim(id, 'verification', 'reviewer').id, {
    ...report,
    conditions: [{ id: 'c1', met, evidence: 'checked' }],
  });
  return id;
}
function stage(id: string, main: MainMatch = null, triage?: TriageDecision) {
  const detail = store.get(id);
  return plannedStage({
    item: detail.item,
    executions: detail.executions,
    inMain: () => main,
    ...(triage ? { triage } : {}),
  });
}

describe('planned stages', () => {
  it('keeps an unjudged item in triage and applies a triage result', () => {
    const id = store.create(input).id;
    expect(stage(id)).toMatchObject({ stage: 'triage', basis: 'not triaged' });
    expect(stage(id, null, 'defer').stage).toBe('deferred');
    expect(stage(id, null, 'withdraw').stage).toBe('withdrawn');
    expect(stage(id, null, 'todo').stage).toBe('triage');
  });
  it('flags a design that waits for the owner instead of giving it its own stage', () => {
    const id = store.create(input).id;
    store.design(id, { size: 'small', brief: 'b', scope: ['src/'], plan: 'p', topic: 't' }, 'r');
    expect(stage(id)).toMatchObject({ stage: 'triage', flags: ['awaiting-approval'] });
  });
  it('does not flag a rejected design as awaiting approval', () => {
    const id = store.create(input).id;
    const pending = store.design(id, { size: 'small', brief: 'b', scope: ['src/'], plan: 'p', topic: 't' }, 'r');
    store.decideApproval(id, pending.approval!.id, 'rejected', 'owner', 'not now');
    expect(stage(id)).toMatchObject({ stage: 'triage', flags: [], basis: 'design rejected' });
    expect(boardStage(store.get(id).item, [], () => false).flags).toEqual([]);
  });
  it('keeps work whose latest report is partial in todo and flags it partial', () => {
    const id = implemented();
    store.finish(claim(id, 'implementation', 'impl').id, { ...report, partial: true, remaining: ['the rest'] });
    expect(store.get(id).item.status).toBe('ready');
    expect(stage(id, 'ancestor')).toMatchObject({
      stage: 'todo',
      flags: ['partial'],
      basis: expect.stringContaining('partial'),
    });
    const detail = store.get(id);
    expect(boardStage(detail.item, detail.executions, () => false)).toMatchObject({
      stage: 'todo',
      flags: ['partial'],
    });
  });
  it('does not count a change that main reverted as merged', () => {
    const id = verified(true);
    expect(stage(id, 'reverted')).toMatchObject({ stage: 'mergeable', main: 'reverted' });
    const unverified = implemented();
    expect(stage(unverified, 'reverted')).toMatchObject({ stage: 'review', flags: [], main: 'reverted' });
  });
  it('puts authorized work without a commit in todo and marks a running implementation', () => {
    const id = authorized();
    expect(stage(id).stage).toBe('todo');
    claim(id, 'implementation', 'impl');
    expect(stage(id)).toMatchObject({ stage: 'todo', flags: ['running'] });
  });
  it('waits for review until a passing verification, even when main already has the commit', () => {
    const id = implemented();
    expect(stage(id)).toMatchObject({ stage: 'review', flags: [] });
    expect(stage(id, 'ancestor')).toMatchObject({ stage: 'review', flags: ['merged-unverified'] });
  });
  it('sends failed work back to todo and counts the send-back', () => {
    const id = verified(false);
    expect(stage(id)).toMatchObject({ stage: 'todo', sentBack: 1, flags: ['sent-back'] });
  });
  it('moves verified work by main: mergeable before, follow-up after while a production check is open', () => {
    const id = verified(true);
    expect(store.get(id).item.status).toBe('awaiting-integration');
    expect(stage(id).stage).toBe('mergeable');
    for (const match of ['ancestor', 'tree', 'patch'] as const)
      expect(stage(id, match)).toMatchObject({ stage: 'follow-up', main: match });
  });
  it('counts verified work in main with nothing left as done', () => {
    const id = verified(true, { ...input, acceptance: [input.acceptance[0]] });
    expect(store.get(id).item.status).toBe('awaiting-integration');
    expect(stage(id, 'tree')).toMatchObject({ stage: 'done', main: 'tree' });
  });
  it('keeps a stored deferral as deferred', () => {
    const id = store.create(input).id;
    store.transition(id, 'deferred', 'after the panel');
    expect(stage(id)).toMatchObject({ stage: 'deferred', basis: 'stored deferred' });
  });
  it('marks a pause without changing the stage', () => {
    const id = authorized();
    store.pause(id, { kind: 'waiting-user', reason: '等用户', by: 'agent' });
    expect(stage(id)).toMatchObject({ stage: 'todo', flags: ['paused'] });
  });
  it('maps closed items to done or withdrawn', () => {
    const withdrawn = store.create(input).id;
    store.transition(withdrawn, 'withdrawn', 'not needed', undefined, 'obsolete');
    expect(stage(withdrawn).stage).toBe('withdrawn');
  });
  it('gives every item exactly one stage, so the matrix adds up to the open total', () => {
    const ids = [store.create(input).id, authorized(), implemented(), verified(true), verified(false)];
    const rows = ids.map((id) => ({ status: store.get(id).item.status, stage: stage(id).stage }));
    expect(rows.every((row) => plannedStages.includes(row.stage))).toBe(true);
    const matrix = stageMatrix(rows);
    const total = Object.values(matrix).reduce((sum, row) => sum + Object.values(row).reduce((a, b) => a + b, 0), 0);
    expect(total).toBe(ids.length);
  });
});

describe('panel stages', () => {
  it('maps every stored status to one stage, the open ones to the six open stages', () => {
    const open = itemStatuses.filter((status) => !['done', 'withdrawn', 'absorbed'].includes(status));
    for (const status of open) expect(openStages).toContain(statusStage(status, false));
    expect(statusStage('proposed', false)).toBe('triage');
    expect(statusStage('deferred', false)).toBe('deferred');
    expect(statusStage('ready', false)).toBe('todo');
    expect(statusStage('implementing', false)).toBe('todo');
    expect(statusStage('implementing', true)).toBe('review');
    expect(statusStage('awaiting-verification', true)).toBe('review');
    expect(statusStage('verifying', true)).toBe('review');
    expect(statusStage('awaiting-confirmation', true)).toBe('mergeable');
    expect(statusStage('awaiting-integration', true)).toBe('mergeable');
    expect(statusStage('follow-up', true)).toBe('follow-up');
    expect(statusStage('absorbed', false)).toBe('withdrawn');
  });
  it('takes the stage from the store and the flags from the planned rules', () => {
    const id = implemented();
    const detail = store.get(id);
    expect(boardStage(detail.item, detail.executions, () => false)).toEqual({
      stage: 'review',
      flags: [],
      sentBack: 0,
    });
    expect(boardStage(detail.item, detail.executions, () => true).flags).toEqual(['merged-unverified']);
  });
  it('does not ask the build about verified work, which is merged on purpose', () => {
    const id = verified(true);
    const detail = store.get(id);
    let asked = 0;
    const result = boardStage(detail.item, detail.executions, () => {
      asked += 1;
      return true;
    });
    expect(result).toEqual({ stage: 'mergeable', flags: [], sentBack: 0 });
    expect(asked).toBe(0);
  });
  it('counts send-backs on open work', () => {
    const id = verified(false);
    const detail = store.get(id);
    expect(boardStage(detail.item, detail.executions, () => false)).toMatchObject({
      stage: statusStage(detail.item.status, true),
      sentBack: 1,
      flags: ['sent-back'],
    });
  });
});
