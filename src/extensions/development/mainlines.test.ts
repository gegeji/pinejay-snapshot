import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMainlinePlan, buildMainlineView, formatMainlineView, type MainlinePlan } from './mainlines.js';
import {
  bindWorkStoreAuthority,
  handleWorkStoreRpc,
  openWorkStore,
  WorkStore,
  WorkStoreRpcError,
  type WorkStoreRpcRequest,
  type WorkStoreRpcResponse,
} from './store.js';
import type { NewWorkItem, WorkItem } from './types.js';

const item = (id: string, extra: Partial<NewWorkItem> = {}): NewWorkItem => ({
  id,
  title: `title ${id}`,
  kind: 'debt',
  module: 'workflow',
  purpose: 'order work by the user goal',
  impact: 'mainline work waits behind side work',
  description: 'mainline test item',
  acceptance: ['works'],
  ...extra,
});
const mainline = (id: string, extra: Partial<NewWorkItem> = {}) =>
  item(id, { kind: 'mainline', authorizedBy: 'user 2026-09-26', ...extra });

let directory: string;
let store: WorkStore;
let sessions = 0;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'development-mainlines-'));
  store = new WorkStore(path.join(directory, 'items.sqlite'));
});
afterEach(() => {
  store.close();
  fs.rmSync(directory, { recursive: true, force: true });
});
function ready(id: string, extra: Partial<NewWorkItem> = {}) {
  store.create(item(id, extra));
  const requested = store.design(id, { size: 'small', scope: ['src/'], plan: 'p', topic: 't' }, 'review');
  return store.decideApproval(id, requested.approval!.id, 'approved', 'owner');
}
function claim(id: string) {
  const session = `claude-1789500000000-m${(sessions += 1)}`;
  store.recordSession({ id: session, tool: 'claude', cwd: directory, branch: 'main' });
  return store.claim({ itemId: id, role: 'implementation', agent: 'impl', session, topic: 't', worktree: directory });
}

describe('mainlines', () => {
  it('is added only with the user authorization and never enters the execution path', () => {
    expect(() => store.create(item('ML', { kind: 'mainline' }))).toThrow('Only the user adds mainlines');
    const created = store.create(mainline('ML', { rank: 1 }));
    expect(created).toMatchObject({ kind: 'mainline', status: 'ready', rank: 1, authorizedBy: 'user 2026-09-26' });
    expect(store.eligible('implementation')).toEqual([]);
    expect(() => claim('ML')).toThrow('not eligible');
    expect(() => store.design('ML', { size: 'small', scope: ['src/'], plan: 'p', topic: 't' }, 'r')).toThrow(
      'is a mainline',
    );
    expect(() => store.pause('ML', { kind: 'waiting-user', reason: 'r', by: 'agent' })).toThrow('is a mainline');
    expect(() => store.complete('ML', 'a'.repeat(40))).toThrow('is a mainline');
    expect(() => store.transition('ML', 'done', 'finished')).toThrow('authorizedBy');
    expect(store.transition('ML', 'done', 'finished', 'user').status).toBe('done');
    expect(store.transition('ML', 'ready', 'reopened', 'user').status).toBe('ready');
    expect(() => store.transition('ML', 'proposed', 'r', 'user')).toThrow('Cannot move mainline');
  });

  it('hangs items under a mainline, never makes a mainline a dependency, and keeps mainlines at the root', () => {
    store.create(mainline('ML'));
    store.create(item('PLAIN'));
    expect(() => store.create(item('A', { dependencies: ['ML'] }))).toThrow('ML is a mainline');
    expect(() => store.create(item('A', { rank: 2 }))).toThrow('rank applies only to mainlines');
    expect(() => store.create(mainline('ML2', { parent: 'ML' }))).toThrow('hangs under no item');
    expect(store.create(item('A', { mainline: 'ML' }))).toMatchObject({ parent: 'ML', mainline: 'ML' });
    expect(() => store.assignMainline('PLAIN', 'A', 'r')).toThrow('A is not a mainline');
    expect(() => store.assignMainline('ML', 'ML', 'r')).toThrow('hangs under no other item');
    expect(store.assignMainline('PLAIN', 'ML', 'user assigned').mainline).toBe('ML');
    expect(store.assignMainline('PLAIN', null, 'user moved it out').mainline).toBeUndefined();
    expect(() => store.amend('ML', { ...mainline('ML'), kind: 'debt' } as NewWorkItem, 'retype')).toThrow(
      'keeps its kind',
    );
    expect(() => store.amend('PLAIN', { ...item('PLAIN'), kind: 'mainline' }, 'retype')).toThrow('keeps its kind');
  });

  it('changes rank only with authorization and records each change in history', () => {
    store.create(mainline('ML'));
    expect(() => store.rankMainline('ML', 2, '', 'reorder')).toThrow('Only the user ranks mainlines');
    expect(() => store.rankMainline('ML', 0, 'user', 'reorder')).toThrow('rank must be');
    store.create(item('PLAIN'));
    expect(() => store.rankMainline('PLAIN', 1, 'user', 'reorder')).toThrow('not a mainline');
    store.rankMainline('ML', 2, 'user said second', 'reorder');
    const ranked = store.rankMainline('ML', 1, 'user said first', 'reorder');
    expect(ranked).toMatchObject({ rank: 1, rankAuthorizedBy: 'user said first' });
    const history = store.get('ML').history!;
    const ranks = history.map(
      (_, index) => (store.historyEntry('ML', index + 1, { item: true }) as { item: { rank?: number } }).item.rank,
    );
    expect(ranks).toEqual([undefined, 2, 1]);
    expect(history.at(-1)!.reason).toBe('Rank 2 -> 1: reorder');
    expect(() => store.amend('ML', { ...mainline('ML'), rank: 5 }, 'sneak')).toThrow('mainline-rank');
  });

  it('changes an item mainline on amend without invalidating its verification', () => {
    store.create(mainline('ML'));
    const before = ready('A');
    const amended = store.amend('A', { ...item('A'), mainline: 'ML' }, 'assign');
    expect(amended).toMatchObject({ status: 'ready', mainline: 'ML', authorizedBy: 'owner' });
    expect(amended.verificationEpoch).toBe(before.verificationEpoch);
    expect(store.amend('A', item('A'), 'retitle').mainline).toBe('ML');
    expect(store.amend('A', { ...item('A'), mainline: null }, 'clear').mainline).toBeUndefined();
  });

  it('converts a paused item into an open mainline', () => {
    ready('WAS');
    claim('WAS');
    expect(() => store.declareMainline('WAS', 'user', 'goal')).toThrow('active execution');
    store.pause('WAS', { kind: 'waiting-user', reason: 'waiting for the user', by: 'impl' });
    expect(store.get('WAS').item).toMatchObject({ status: 'ready', pause: { kind: 'waiting-user' } });
    expect(() => store.declareMainline('WAS', '', 'goal')).toThrow('authorizedBy');
    const converted = store.declareMainline('WAS', 'user set it as mainline two', 'goal');
    expect(converted).toMatchObject({ kind: 'mainline', status: 'ready', authorizedBy: 'user set it as mainline two' });
    expect(converted.pause).toBeUndefined();
    expect(store.declareMainline('WAS', 'user', 'again')).toEqual(converted);
    ready('DEP');
    store.create(item('NEEDS', { dependencies: ['DEP'] }));
    expect(() => store.declareMainline('DEP', 'user', 'goal')).toThrow('Items depend on DEP');
  });

  it('puts the items of higher-ranked mainlines first in next', () => {
    store.create(mainline('ML1', { rank: 1 }));
    store.create(mainline('ML2', { rank: 2 }));
    store.create(mainline('UNRANKED'));
    ready('LOOSE', { priority: 100 });
    ready('SECOND', { priority: 90, mainline: 'ML2' });
    ready('FIRST', { priority: 10, mainline: 'ML1' });
    ready('NORANK', { priority: 95, mainline: 'UNRANKED' });
    expect(store.eligible('implementation').map((i) => i.id)).toEqual(['FIRST', 'SECOND', 'LOOSE', 'NORANK']);
    store.rankMainline('ML2', 1, 'user', 'swap');
    store.rankMainline('ML1', 2, 'user', 'swap');
    expect(store.eligible('implementation')[0].id).toBe('SECOND');
    expect(() => store.transition('ML2', 'done', 'finished', 'user')).toThrow('still has open child items: SECOND');
    store.transition('ML2', 'withdrawn', 'dropped', 'user');
    expect(store.eligible('implementation').map((i) => i.id)).toEqual(['FIRST', 'LOOSE', 'NORANK', 'SECOND']);
  });

  it('lists mainlines by rank with dependency-ordered items, progress and next step', () => {
    store.create(mainline('ML-B', { rank: 2, title: 'second' }));
    store.create(mainline('ML-A', { rank: 1, title: 'first' }));
    store.create(mainline('ML-C', { title: 'empty' }));
    ready('STEP1', { mainline: 'ML-A', priority: 1 });
    ready('STEP2', { mainline: 'ML-A', priority: 50, dependencies: ['STEP1'] });
    ready('SIDE', { mainline: 'ML-A', priority: 20 });
    ready('B1', { mainline: 'ML-B' });
    store.pause('B1', { kind: 'waiting-external', reason: 'external', by: 'agent' });
    store.create(item('LOOSE'));
    const view = store.mainlines();
    expect(view.mainlines.map((m) => [m.id, m.rank, m.progress])).toEqual([
      ['ML-A', 1, 'pending'],
      ['ML-B', 2, 'paused'],
      ['ML-C', null, 'empty'],
    ]);
    const first = view.mainlines[0];
    expect(first.members.map((m) => [m.id, m.next])).toEqual([
      ['SIDE', 'implementation'],
      ['STEP1', 'implementation'],
      ['STEP2', null],
    ]);
    expect(first.next?.id).toBe('SIDE');
    expect(first.counts).toEqual({ ready: 3 });
    expect(view.unassignedOpen).toBe(1);
    claim('STEP1');
    expect(store.mainlines().mainlines[0]).toMatchObject({ progress: 'in-progress', next: { id: 'SIDE' } });
    store.transition('ML-B', 'withdrawn', 'dropped', 'user');
    expect(store.mainlines().mainlines.map((m) => m.id)).toEqual(['ML-A', 'ML-C']);
    expect(store.mainlines({ all: true }).mainlines.map((m) => [m.id, m.progress])).toEqual([
      ['ML-A', 'in-progress'],
      ['ML-C', 'empty'],
      ['ML-B', 'withdrawn'],
    ]);
    const text = formatMainlineView(store.mainlines());
    expect(text).toContain('Mainline 1 · ML-A first');
    expect(text).toContain('next: SIDE [implementation] title SIDE');
    expect(text).toContain('- STEP1 [ready] title STEP1');
    expect(text).toContain('Unranked · ML-C empty');
    expect(text).toContain('Open items outside any mainline: 2');
  });

  it('applies a mainline plan once and repeats as a no-op', () => {
    ready('WAS');
    store.pause('WAS', { kind: 'waiting-user', reason: 'waiting', by: 'agent' });
    ready('M1');
    store.create(item('M2'));
    const plan: MainlinePlan = {
      mainlines: [
        { id: 'WAS', rank: 2, authorizedBy: 'user', reason: 'mainline two', members: ['M1'] },
        {
          id: 'NEW',
          rank: 1,
          authorizedBy: 'user',
          reason: 'mainline one',
          members: ['M2'],
          create: {
            title: 'new',
            module: 'workflow',
            purpose: 'p',
            impact: 'i',
            description: 'd',
            acceptance: ['a'],
          },
        },
      ],
    };
    const planned = applyMainlinePlan(store, plan, { dryRun: true });
    expect(planned.map((a) => `${a.action}:${a.id}`)).toEqual([
      'declare:WAS',
      'rank:WAS',
      'assign:M1',
      'create:NEW',
      'assign:M2',
    ]);
    expect(store.get('WAS').item.kind).toBe('debt');
    expect(applyMainlinePlan(store, plan)).toEqual(planned);
    expect(applyMainlinePlan(store, plan)).toEqual([]);
    expect(store.mainlines().mainlines.map((m) => [m.id, m.rank, m.members.map((x) => x.id)])).toEqual([
      ['NEW', 1, ['M2']],
      ['WAS', 2, ['M1']],
    ]);
    expect(() => applyMainlinePlan(store, { mainlines: [{ ...plan.mainlines[0], members: ['MISSING'] }] })).toThrow(
      'Unknown work item: MISSING',
    );
  });
});

describe('items awaiting confirmation', () => {
  it('counts what they wait for apart from progress, and leaves untriaged and deferred items out of progress', () => {
    const now = Date.now();
    const at = (days: number) => new Date(now + days * 86_400_000).toISOString();
    const base = {
      ...item('x'),
      status: 'ready',
      mainline: 'ML',
      dependencies: [],
      priority: 0,
      createdAt: at(-30),
    } as unknown as WorkItem;
    const code = { id: 'c1', text: 'code', check: 'code', state: 'met' } as const;
    const production = { id: 'c2', text: 'prod', check: 'production', via: '/api/x', state: 'open' } as const;
    const user = { id: 'c3', text: 'user', check: 'user', state: 'open' } as const;
    const items = [
      { ...base, ...mainline('ML'), status: 'ready', mainline: undefined, acceptance: [] },
      { ...base, id: 'PROD', status: 'follow-up', acceptance: [code, production] },
      { ...base, id: 'BOTH', status: 'follow-up', acceptance: [code, production, user] },
      { ...base, id: 'LATER', status: 'follow-up', acceptance: [code, { ...user, notBefore: at(3) }] },
      { ...base, id: 'INBOX', status: 'proposed', acceptance: [code] },
      { ...base, id: 'LATER-ON', status: 'deferred', acceptance: [code] },
    ] as WorkItem[];
    const view = buildMainlineView(items, new Map());
    expect(view.mainlines[0]).toMatchObject({
      progress: 'in-progress',
      confirmation: { production: 2, user: 1, notDue: 1 },
      paused: 0,
    });
    expect(formatMainlineView(view)).toContain('live, follow-up: production check 2, user 1, not yet due 1');
    const inbox = buildMainlineView([items[0], items[4], items[5]], new Map());
    expect(inbox.mainlines[0].progress).toBe('pending');
  });
});

describe('mainlines through the development authority', () => {
  const config = { version: 1 as const, sshTarget: 'oracle', codeRoot: '/data/nanoclaw/code', node: '/usr/bin/node' };
  let localFile: string;
  let remoteFile: string;
  beforeEach(() => {
    localFile = path.join(directory, 'data', 'development.sqlite');
    remoteFile = path.join(directory, 'remote.sqlite');
    new WorkStore(localFile).close();
  });

  it('carries the new fields and commands over RPC', () => {
    const calls: WorkStoreRpcRequest[] = [];
    const transport = (request: WorkStoreRpcRequest): WorkStoreRpcResponse => {
      calls.push(request);
      return handleWorkStoreRpc(remoteFile, request);
    };
    bindWorkStoreAuthority(localFile, config, transport);
    const bound = openWorkStore(directory, { accessToken: null, authorityTransport: transport });
    try {
      bound.create(mainline('ML'));
      bound.create(item('A', { mainline: 'ML' }));
      bound.create(item('B'));
      const requested = bound.design(
        'A',
        { size: 'small', brief: 'b', scope: ['src/'], plan: 'p', topic: 't' },
        'review',
      );
      const website = new WorkStore(remoteFile);
      website.decideApproval('A', requested.approval!.id, 'approved', 'owner');
      website.close();
      expect(() => bound.rankMainline('ML', 1, '', 'r')).toThrow('Only the user ranks mainlines');
      bound.rankMainline('ML', 1, 'user', 'first');
      bound.assignMainline('B', 'ML', 'user');
      calls.length = 0;
      const view = bound.mainlines();
      expect(calls.map((c) => (c.operation === 'merge' ? 'merge' : c.method))).toEqual(['mainlines']);
      expect(view.mainlines[0]).toMatchObject({ id: 'ML', rank: 1, next: { id: 'A', next: 'implementation' } });
      expect(
        applyMainlinePlan(bound, {
          mainlines: [{ id: 'ML', rank: 1, authorizedBy: 'u', reason: 'r', members: ['A', 'B'] }],
        }),
      ).toEqual([]);
    } finally {
      bound.close();
    }
    const authority = new WorkStore(remoteFile, { readonly: true });
    expect(authority.get('B').item.mainline).toBe('ML');
    authority.close();
  });

  it('refuses to send mainline fields to an authority on older code', () => {
    const calls: WorkStoreRpcRequest[] = [];
    const older = (request: WorkStoreRpcRequest): WorkStoreRpcResponse => {
      calls.push(request);
      if (request.operation !== 'merge' && ['features', 'mainlines', 'assignMainline'].includes(request.method)) {
        const kind = request.operation === 'query' ? 'query' : 'method';
        throw new WorkStoreRpcError(`Unsupported work store RPC ${kind}: ${request.method}`, 'rejected');
      }
      return handleWorkStoreRpc(remoteFile, request);
    };
    bindWorkStoreAuthority(localFile, config, older);
    const bound = openWorkStore(directory, { accessToken: null, authorityTransport: older });
    try {
      calls.length = 0;
      expect(() => bound.create(item('A', { mainline: 'ML' }))).toThrow('does not support mainline yet');
      expect(() => bound.create(mainline('ML'))).toThrow('does not support mainline yet');
      expect(calls.every((c) => c.operation === 'query')).toBe(true);
      expect(() => bound.mainlines()).toThrow('deploy the new commit there first');
      expect(bound.create(item('PLAIN')).id).toBe('PLAIN');
    } finally {
      bound.close();
    }
  });
});
