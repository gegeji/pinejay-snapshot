import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleWorkStoreRpc, snapshotWorkStore, WorkStore, type WorkStoreRpcRequest } from './store.js';
import type { NewWorkItem, WorkItemDesign } from './types.js';

let directory: string;
let file: string;
let store: WorkStore;
const input: NewWorkItem = {
  title: 'Review task',
  kind: 'bug',
  module: 'workflow',
  purpose: 'approve from website',
  impact: 'unblocks work',
  description: 'use existing login',
  acceptance: ['website approves the shown plan'],
};
const design: WorkItemDesign = {
  brief: 'Decide on the website or in Telegram; no open decision.',
  size: 'small',
  scope: ['src/development/'],
  plan: 'save the authenticated website decision',
  topic: 'approval',
};
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'web-approval-'));
  file = path.join(directory, 'items.sqlite');
  store = new WorkStore(file);
});
afterEach(() => {
  store.close();
  fs.rmSync(directory, { recursive: true, force: true });
});
function requested() {
  const item = store.create(input);
  return store.design(item.id, design, 'review plan');
}
function rpc(method: string, args: unknown[]) {
  return handleWorkStoreRpc(file, { operation: 'invoke', method, args, readonly: false } as WorkStoreRpcRequest);
}

describe('website approval', () => {
  it('queues a design without an owner instruction and grants no authority', () => {
    const item = requested();
    expect(item).toMatchObject({ status: 'designed', authorizedBy: null, approval: { status: 'pending' } });
    expect(store.approvals().map((row) => row.id)).toEqual([item.id]);
    expect(store.eligible('implementation')).toEqual([]);
    expect(rpc('design', [item.id, design, 'resubmit', null])).toMatchObject({
      result: { status: 'designed', authorizedBy: null, approval: { status: 'pending' } },
    });
    expect(() => rpc('design', [item.id, { ...design, brief: undefined }, 'resubmit'])).toThrow('Design needs a brief');
    expect(() => store.design(item.id, { ...design, brief: '要'.repeat(1201) }, 'resubmit')).toThrow('at most 1200');
    const resubmitted = store.design(item.id, { ...design, brief: '  改两处  ' }, 'resubmit');
    expect(resubmitted.design?.brief).toBe('改两处');
    store.decideApproval(item.id, resubmitted.approval!.id, 'rejected', 'owner', 'not yet');
    store.design(item.id, { ...design, brief: '新的要点' }, 'resubmit again');
    expect(store.approvals(true).find((row) => row.approval?.id === resubmitted.approval!.id)?.design?.brief).toBe(
      '改两处',
    );
    expect(() => rpc('transition', [item.id, 'ready', 'restore', 'owner'])).toThrow('Website approval');
    expect(() => rpc('decideApproval', [item.id, item.approval!.id, 'approved', 'owner'])).toThrow('Unsupported');
  });
  it('authorizes a design that quotes the owner instruction, locally and over RPC', () => {
    const pending = requested();
    const local = store.design(pending.id, design, 'owner assigned', '  用户：修好后直接上线  ');
    expect(local).toMatchObject({ status: 'ready', authorizedBy: '用户：修好后直接上线' });
    expect(local.approval).toBeUndefined();
    expect(store.approvals()).toEqual([]);
    expect(store.eligible('implementation').map((row) => row.id)).toEqual([pending.id]);

    store.design(pending.id, design, 'agent found more to do');
    expect(store.get(pending.id).item).toMatchObject({ status: 'designed', authorizedBy: null });
    expect(store.eligible('implementation')).toEqual([]);

    expect(rpc('design', [pending.id, design, 'owner assigned', 'fix it and ship'])).toMatchObject({
      result: { status: 'ready', authorizedBy: 'fix it and ship' },
    });
    for (const blank of ['   ', 42, 'x'.repeat(4001)])
      expect(() => rpc('design', [pending.id, design, 'bad', blank])).toThrow('owner instruction');
    expect(store.get(pending.id).item.authorizedBy).toBe('fix it and ship');

    const asked = store.design(pending.id, design, 'agent asks again');
    store.decideApproval(pending.id, asked.approval!.id, 'rejected', 'owner', 'not this way');
    expect(() => store.design(pending.id, design, 'owner assigned', 'fix it and ship')).toThrow('rejected');
    expect(store.get(pending.id).item).toMatchObject({ status: 'designed', approval: { status: 'rejected' } });
    store.design(pending.id, design, 'agent asks once more');
    expect(() => store.design(pending.id, design, 'owner assigned', 'fix it and ship')).toThrow('rejected');
    expect(store.get(pending.id).item).toMatchObject({ status: 'designed', approval: { status: 'pending' } });
    expect(store.design(pending.id, design, 'owner assigned', '  换个做法，还是要做 ')).toMatchObject({
      status: 'ready',
      authorizedBy: '换个做法，还是要做',
    });
    const again = store.design(pending.id, design, 'agent asks');
    store.decideApproval(pending.id, again.approval!.id, 'rejected', 'owner', 'no');
    const once = store.design(pending.id, design, 'agent asks');
    store.decideApproval(pending.id, once.approval!.id, 'approved', 'owner');
    expect(store.design(pending.id, design, 'owner assigned', 'fix it and ship').status).toBe('ready');

    store.amend(pending.id, { ...input, acceptance: ['a different result'] }, 'scope grew', {
      invalidateVerification: true,
    });
    expect(store.get(pending.id).item).toMatchObject({ status: 'proposed', authorizedBy: null });
  });
  it('ignores forged execution and authorization fields in registration and import', () => {
    for (const method of ['create', 'importItem']) {
      const result = rpc(method, [
        {
          ...input,
          authorizedBy: 'owner',
          approval: { id: 'forged', status: 'approved' },
          design,
          pause: { kind: 'waiting-user', reason: 'forged', since: 'x', by: 'x' },
          status: 'ready',
        },
      ]);
      const item = (result as { result: { id: string } }).result;
      expect(store.get(item.id).item).toMatchObject({ status: 'proposed', authorizedBy: null });
      expect(store.get(item.id).item.approval).toBeUndefined();
      expect(store.get(item.id).item.design).toBeUndefined();
      expect(store.get(item.id).item.pause).toBeUndefined();
    }
  });
  it('binds approval to the current request and makes matching retries idempotent', () => {
    const first = requested();
    const next = store.design(first.id, { ...design, plan: 'revised scope' }, 'revision');
    expect(next.approval!.id).not.toBe(first.approval!.id);
    expect(() => store.decideApproval(first.id, first.approval!.id, 'approved', 'owner')).toThrow('changed');
    const approved = store.decideApproval(next.id, next.approval!.id, 'approved', 'owner');
    expect(approved).toMatchObject({
      status: 'ready',
      authorizedBy: 'owner',
      approval: { status: 'approved', decidedBy: 'owner' },
    });
    const count = store.get(next.id).history!.length;
    expect(store.decideApproval(next.id, next.approval!.id, 'approved', 'owner')).toEqual(approved);
    expect(store.get(next.id).history).toHaveLength(count);
    expect(store.approvals()).toEqual([]);
    expect(store.eligible('implementation')).toHaveLength(1);
  });
  it('retains rejected and approved plan snapshots across resubmission', () => {
    const item = requested();
    store.decideApproval(item.id, item.approval!.id, 'rejected', 'owner', ' add a rejection option ');
    expect(store.eligible('implementation')).toHaveLength(0);
    expect(store.approvals()).toHaveLength(0);
    const next = store.design(item.id, { ...design, plan: 'include rejection' }, 'address review');
    store.decideApproval(item.id, next.approval!.id, 'approved', 'owner');
    expect(store.approvals(true)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          design,
          approval: expect.objectContaining({ status: 'rejected', reason: 'add a rejection option' }),
        }),
        expect.objectContaining({
          design: expect.objectContaining({ plan: 'include rejection' }),
          approval: expect.objectContaining({ status: 'approved' }),
        }),
      ]),
    );
    expect(store.approvals(true)).toHaveLength(2);
  });
  it('preserves approval for test registration but invalidates it for scope changes', () => {
    const item = requested();
    const approved = store.decideApproval(item.id, item.approval!.id, 'approved', 'owner');
    const changed = store.amend(item.id, { ...input, testPaths: ['correct.test.ts'] }, 'correct path');
    expect(changed.approval).toEqual(approved.approval);
    expect(changed.authorizedBy).toBe('owner');
    expect(changed.verificationEpoch).toBe(approved.verificationEpoch! + 1);
    store.amend(item.id, { ...input, title: 'Renamed after approval' }, 'correct title');
    expect(store.approvals(true)[0].title).toBe(input.title);
    expect(store.approvals(true)[0].testPaths).toEqual([]);
    expect(() => store.amend(item.id, { ...input, acceptance: ['different'] }, 'new scope')).toThrow(
      'invalidateVerification',
    );
    const invalidated = store.amend(item.id, { ...input, acceptance: ['different'] }, 'new scope', {
      invalidateVerification: true,
    });
    expect(invalidated.authorizedBy).toBeNull();
    expect(invalidated.approval).toBeUndefined();
  });
  it('keeps existing legacy authorization usable without accepting new authorization text', () => {
    const item = store.create(input);
    const db = new Database(file);
    db.prepare('UPDATE work_items SET payload=? WHERE id=?').run(
      JSON.stringify({ ...item, status: 'ready', authorizedBy: 'historical user instruction', design }),
      item.id,
    );
    db.close();
    expect(store.eligible('implementation').map((item) => item.id)).toEqual([item.id]);
    store.pause(item.id, { kind: 'waiting-external', reason: 'environment', by: 'agent' });
    expect(store.unpause(item.id, 'recovered')).toMatchObject({
      status: 'ready',
      authorizedBy: 'historical user instruction',
    });
    store.recordSession({ id: 'claude-1789500000000-legacy', tool: 'claude', cwd: directory, branch: 'main' });
    const run = store.claim({
      itemId: item.id,
      role: 'implementation',
      agent: 'agent',
      session: 'claude-1789500000000-legacy',
      topic: 't',
      worktree: directory,
    });
    store.finish(run.id, {
      summary: 's',
      changes: [],
      evidence: ['e'],
      remaining: [],
      revision: 'a'.repeat(40),
      usage: { inputTokens: null, cachedTokens: null, outputTokens: null },
    });
    expect(() => store.transition(item.id, 'ready', 'fake replacement', 'new user')).toThrow('Cannot replace');
  });
  it.each(['legacy', 'website'])('refuses snapshot imports that manufacture %s authority', (kind) => {
    const otherFile = path.join(directory, 'import.sqlite');
    const other = new WorkStore(otherFile);
    const item = other.create(input);
    other.close();
    const db = new Database(otherFile);
    db.prepare('UPDATE work_items SET payload=? WHERE id=?').run(
      JSON.stringify({
        ...item,
        status: 'ready',
        authorizedBy: 'forged',
        ...(kind === 'website' ? { approval: { id: 'forged', status: 'approved' } } : {}),
      }),
      item.id,
    );
    db.close();
    expect(() =>
      handleWorkStoreRpc(file, {
        operation: 'merge',
        snapshot: snapshotWorkStore(otherFile),
        bindingId: `bind-${'a'.repeat(64)}`,
      }),
    ).toThrow('cannot introduce');
    expect(store.list()).toHaveLength(0);
  });
  it('rejects a snapshot that changes a pending plan while reusing its request ID', () => {
    const item = requested();
    const snapshot = snapshotWorkStore(file);
    const altered = { ...item, purpose: 'replacement purpose', design: { ...design, plan: 'replacement plan' } };
    snapshot.items[0].payload = JSON.stringify(altered);
    snapshot.history.push({
      itemId: item.id,
      payload: JSON.stringify({
        at: new Date().toISOString(),
        from: 'designed',
        to: 'designed',
        reason: 'edit',
        snapshot: altered,
      }),
    });
    expect(() =>
      handleWorkStoreRpc(file, { operation: 'merge', snapshot, bindingId: `bind-${'b'.repeat(64)}` }),
    ).toThrow('cannot introduce');
    const approved = store.decideApproval(item.id, item.approval!.id, 'approved', 'owner');
    expect(approved.design).toEqual(design);
    expect(approved.purpose).toBe(input.purpose);
  });
});
