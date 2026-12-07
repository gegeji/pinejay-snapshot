import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeDeployed, newRefusals } from './integration-sweep.js';
import { WorkStore } from './store.js';
import type { ConditionInput, ExecutionReport } from './types.js';

const sha = 'a'.repeat(40);
const other = 'b'.repeat(40);
const report: ExecutionReport = {
  summary: 'done',
  changes: ['a'],
  evidence: ['b'],
  remaining: [],
  revision: sha,
  usage: { inputTokens: null, cachedTokens: null, outputTokens: null },
};
let dir: string;
let store: WorkStore;
let sessions = 0;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'integration-sweep-'));
  store = new WorkStore(path.join(dir, 'items.sqlite'));
});
afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function run(id: string, role: 'implementation' | 'verification', agent: string, revision = sha) {
  const session = `claude-1789500000000-i${(sessions += 1)}`;
  store.recordSession({ id: session, tool: 'claude', cwd: dir, branch: 'main' });
  const execution = store.claim({ itemId: id, role, agent, session, topic: 't', worktree: dir });
  store.finish(
    execution.id,
    role === 'verification'
      ? { ...report, revision, verdict: 'pass', acceptanceEvidence: ['ok'] }
      : { ...report, revision },
  );
}
function verified(acceptance: ConditionInput[] = ['code'], revision = sha, plan?: string): string {
  const { id } = store.create({
    title: '摘要按时段',
    kind: 'bug',
    module: 'a',
    purpose: 'b',
    impact: 'c',
    description: 'd',
    acceptance,
  });
  store.design(
    id,
    plan
      ? { size: 'large', scope: ['src/'], plan, topic: 't', brief: 'b', planContent: '# plan' }
      : { size: 'small', scope: ['src/'], plan: 'p', topic: 't' },
    'r',
    '做这个',
  );
  run(id, 'implementation', 'impl', revision);
  run(id, 'verification', 'review', revision);
  return id;
}
const via = '/api/runtime-board/events?kinds=delivery.sent';

it('closes items whose verified commit the running build holds, into follow-up or done', () => {
  const live = verified(['code', { text: 'delivered at 08:00', check: 'production', via }]);
  const finished = verified(['code only']);
  const waiting = verified(['not deployed'], other);
  const contains = vi.fn((revision: string) => revision === sha);
  const result = closeDeployed(store, { contains, proposalExists: () => false });
  expect(result).toEqual({ closed: [live, finished], refused: [] });
  expect(contains).toHaveBeenCalledTimes(2);
  expect(store.get(live).item).toMatchObject({ status: 'follow-up', integratedRevision: sha });
  expect(store.get(finished).item).toMatchObject({ status: 'done', integratedRevision: sha });
  expect(store.get(waiting).item).toMatchObject({ status: 'awaiting-integration', integratedRevision: null });
  expect(closeDeployed(store, { contains, proposalExists: () => false })).toEqual({ closed: [], refused: [] });
});

it('changes no item when the build record cannot be read', () => {
  const first = verified();
  const second = verified(['other code'], other);
  const contains = (revision: string) => {
    if (revision === other) throw new Error('The build record names no commit');
    return true;
  };
  expect(() => closeDeployed(store, { contains, proposalExists: () => false })).toThrow('names no commit');
  expect(store.get(first).item.status).toBe('awaiting-integration');
  expect(store.get(second).item.status).toBe('awaiting-integration');
});

it('leaves a paused item and one without an independent pass where they are', () => {
  const paused = verified();
  store.pause(paused, { kind: 'waiting-user', reason: 'which store', by: 'agent' });
  const self = verified();
  const [implementation, review] = store.get(self).executions;
  const db = new Database(path.join(dir, 'items.sqlite'));
  db.prepare('UPDATE work_executions SET payload=? WHERE id=?').run(
    JSON.stringify({ ...review, agent: implementation.agent, session: implementation.session }),
    review.id,
  );
  db.close();
  const result = closeDeployed(store, { contains: () => true, proposalExists: () => false });
  expect(result.closed).toEqual([]);
  expect(result.refused).toEqual([{ id: self, reason: expect.stringContaining('independent') }]);
  expect(store.get(paused).item.status).toBe('awaiting-integration');
  expect(store.get(self).item.status).toBe('awaiting-integration');
});

it('records a proposal still in the running checkout as retained', () => {
  const id = verified(['code'], sha, 'docs/proposals/digest.md#steps');
  const proposalExists = vi.fn((file: string) => file === 'docs/proposals/digest.md');
  expect(closeDeployed(store, { contains: () => true, proposalExists }).closed).toEqual([id]);
  expect(store.get(id).item).toMatchObject({
    status: 'done',
    proposalRetained: { path: 'docs/proposals/digest.md', referencedBy: [] },
  });
});

it('closes a squash found in the running build by patch id, recording the commit that carries it', () => {
  const squashed = verified(['code only']);
  const notLive = verified(['other code'], other);
  const landed = 'c'.repeat(40);
  const landing = vi.fn((revision: string) =>
    revision === sha
      ? { commit: landed, match: 'patch' as const, reviewedTree: 'd'.repeat(40), integratedTree: 'e'.repeat(40) }
      : null,
  );
  const result = closeDeployed(store, { contains: () => false, landing, proposalExists: () => false });
  expect(result).toEqual({ closed: [squashed], refused: [] });
  expect(store.get(squashed).item).toMatchObject({
    status: 'done',
    integratedRevision: landed,
    integrationVerification: {
      reviewedRevision: sha,
      tree: 'd'.repeat(40),
      match: 'patch',
      integratedTree: 'e'.repeat(40),
    },
  });
  expect(store.get(notLive).item).toMatchObject({ status: 'awaiting-integration', integratedRevision: null });
  expect(landing).toHaveBeenCalledTimes(2);
});

it('reports each refused item once until its reason changes or it stops being refused', () => {
  const reported = new Map<string, string>();
  const refusal = { id: 'DEV-1', reason: 'no independent pass' };
  expect(newRefusals([refusal], reported)).toEqual([refusal]);
  expect(newRefusals([refusal], reported)).toEqual([]);
  const changed = { id: 'DEV-1', reason: 'still refused, differently' };
  expect(newRefusals([changed], reported)).toEqual([changed]);
  expect(newRefusals([], reported)).toEqual([]);
  expect(newRefusals([changed], reported)).toEqual([changed]);
});
