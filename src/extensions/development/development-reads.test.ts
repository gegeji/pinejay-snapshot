import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkStore } from './store.js';
import type { WorkExecution, WorkItem } from './types.js';
import {
  APPROVALS_CACHE_MS,
  createBuildAnswers,
  createDevelopmentReads,
  DevelopmentReadPendingError,
  LIST_FRESH_MS,
  LIST_MAX_WAIT_MS,
  listEntry,
  type DevelopmentReads,
  type RunningBuild,
} from './development-reads.js';
import { RealtimeHub } from '../../core/runtime-board/realtime-hub.js';

const ids = (entries: Array<{ id: string }>) => entries.map((entry) => entry.id);
const row = (id: string) => ({ id, approval: { id: `request-${id}` } }) as unknown as WorkItem;

function fakeStore() {
  const state = {
    opened: 0,
    closed: 0,
    queries: [] as string[],
    rows: [row('DEV-a')],
    executions: [] as WorkExecution[],
    gate: null as Promise<void> | null,
  };
  const answer = async <T>(name: string, value: () => T): Promise<T> => {
    state.queries.push(name);
    const result = value();
    if (state.gate) await state.gate;
    return result;
  };
  const open = () => {
    state.opened++;
    return {
      approvalsAsync: (processed: boolean) => answer(`approvals:${processed}`, () => [...state.rows]),
      listAsync: () => answer('list', () => [...state.rows]),
      executionsAsync: async () => [...state.executions],
      groupsAsync: () => answer('groups', () => ({ mainlines: [], modules: [], total: state.rows.length })),
      getAsync: (id: string) =>
        answer(`get:${id}`, () => {
          const item = state.rows.find((candidate) => candidate.id === id);
          if (!item) throw new Error(`Unknown work item: ${id}`);
          return { item, executions: state.executions.filter((execution) => execution.itemId === id) };
        }),
      close: () => {
        state.closed++;
      },
    } as unknown as WorkStore;
  };
  return { state, open };
}

const created: DevelopmentReads[] = [];
afterEach(() => {
  for (const reads of created.splice(0)) reads.dispose();
});

function setup(now: () => number = Date.now, build?: RunningBuild) {
  const fake = fakeStore();
  const hub = new RealtimeHub();
  const reads = createDevelopmentReads({ open: fake.open, hub, now, build });
  created.push(reads);
  return { ...fake, hub, reads };
}

describe('panel development reads', () => {
  it('shares one query between simultaneous reads and closes the store', async () => {
    const { state, reads } = setup();
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => (release = resolve));
    const all = Promise.all([reads.list(), reads.list(), reads.groups(), reads.groups()]);
    release();
    const [first, second, groups] = await all;
    expect(first).toBe(second);
    expect(groups.total).toBe(1);
    expect(state.queries).toEqual(['list', 'groups']);
    expect(state.closed).toBe(state.opened);
    await reads.list();
    expect(state.queries).toEqual(['list', 'groups']);
  });

  it('answers an expired list at once and renews it behind the read, once', async () => {
    let clock = 1_000;
    const { state, reads } = setup(() => clock);
    expect(ids(await reads.list())).toEqual(['DEV-a']);
    state.rows = [row('DEV-a'), row('DEV-b')];
    clock += LIST_FRESH_MS + 1;
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => (release = resolve));
    expect(ids(await reads.list())).toEqual(['DEV-a']);
    expect(ids(await reads.list())).toEqual(['DEV-a']);
    expect(state.queries.filter((name) => name === 'list')).toHaveLength(2);
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ids(await reads.list())).toEqual(['DEV-a', 'DEV-b']);
    expect(state.queries.filter((name) => name === 'list')).toHaveLength(2);
  });

  it('never answers from a copy older than a change made through this process or pushed', async () => {
    const { state, reads, hub } = setup();
    expect(ids(await reads.list())).toEqual(['DEV-a']);
    expect((await reads.groups()).total).toBe(1);
    state.rows = [row('DEV-a'), row('DEV-b')];
    hub.publish({ topic: 'board', type: 'development-approvals-dirty', payload: null });
    expect(ids(await reads.list())).toEqual(['DEV-a', 'DEV-b']);
    expect((await reads.groups()).total).toBe(2);
  });

  it('does not store or share a read that started before a change', async () => {
    const { state, reads } = setup();
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => (release = resolve));
    const before = reads.list();
    await new Promise((resolve) => setTimeout(resolve, 0));
    state.rows = [row('DEV-a'), row('DEV-b')];
    reads.invalidate();
    state.gate = null;
    expect(ids(await reads.list())).toEqual(['DEV-a', 'DEV-b']);
    release();
    expect(ids(await before)).toEqual(['DEV-a']);
    expect(ids(await reads.list())).toEqual(['DEV-a', 'DEV-b']);
  });

  it('gives up waiting after the limit when there is no copy, and the read finishes behind it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { state, reads } = setup();
      let release!: () => void;
      state.gate = new Promise<void>((resolve) => (release = resolve));
      const waiting = reads.list();
      const outcome = expect(waiting).rejects.toBeInstanceOf(DevelopmentReadPendingError);
      await vi.advanceTimersByTimeAsync(LIST_MAX_WAIT_MS);
      await outcome;
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(ids(await reads.list())).toEqual(['DEV-a']);
      expect(state.queries.filter((name) => name === 'list')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps each approval view for a short while', async () => {
    let clock = 1_000;
    const { state, reads } = setup(() => clock);
    expect(await reads.approvals(false)).toEqual([row('DEV-a')]);
    await reads.approvals(false);
    await reads.approvals(true);
    expect(state.queries).toEqual(['approvals:false', 'approvals:true']);
    clock += APPROVALS_CACHE_MS;
    await reads.approvals(false);
    expect(state.queries).toEqual(['approvals:false', 'approvals:true', 'approvals:false']);
  });

  it('drops the approvals on the dirty push and does not keep a read that started before it', async () => {
    const { state, reads, hub } = setup();
    await reads.approvals(false);
    state.rows = [row('DEV-a'), row('DEV-b')];
    hub.publish({ topic: 'board', type: 'snapshot-dirty' });
    expect(await reads.approvals(false)).toHaveLength(1);
    hub.publish({ topic: 'board', type: 'development-approvals-dirty' });
    expect(await reads.approvals(false)).toHaveLength(2);

    let release!: () => void;
    state.gate = new Promise<void>((resolve) => (release = resolve));
    const stale = reads.approvals(false);
    hub.publish({ topic: 'board', type: 'development-approvals-dirty' });
    state.rows = [row('DEV-c')];
    const fresh = reads.approvals(false);
    release();
    state.gate = null;
    expect(await stale).toHaveLength(2);
    expect(await fresh).toEqual([row('DEV-c')]);
    const before = state.queries.length;
    expect(await reads.approvals(false)).toEqual([row('DEV-c')]);
    expect(state.queries.length).toBe(before);

    state.gate = new Promise<void>((resolve) => (release = resolve));
    hub.publish({ topic: 'board', type: 'development-approvals-dirty' });
    const outdated = reads.approvals(false);
    hub.publish({ topic: 'board', type: 'development-approvals-dirty' });
    release();
    state.gate = null;
    await outdated;
    await reads.approvals(false);
    expect(state.queries.length).toBe(before + 2);
  });

  it('maps an unknown item to null and passes other failures through', async () => {
    const { reads } = setup();
    expect((await reads.detail('DEV-a'))?.item.id).toBe('DEV-a');
    expect(await reads.detail('DEV-missing')).toBeNull();
    const failing = createDevelopmentReads({
      open: () => {
        throw new Error('synthetic store read failure');
      },
      hub: new RealtimeHub(),
    });
    created.push(failing);
    await expect(failing.approvals(false)).rejects.toThrow('synthetic store read failure');
    await expect(failing.approvals(false)).rejects.toThrow('synthetic store read failure');
  });

  it('drops the approvals after a write through this process', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'development-reads-'));
    const file = path.join(directory, 'development.sqlite');
    try {
      new WorkStore(file).close();
      const reads = createDevelopmentReads({
        open: () => new WorkStore(file, { readonly: true }),
        hub: new RealtimeHub(),
      });
      created.push(reads);
      expect(await reads.approvals(false)).toEqual([]);
      const writer = new WorkStore(file);
      writer.create({
        id: 'DEV-new',
        title: 'synthetic',
        kind: 'bug',
        module: 'workflow',
        purpose: 'p',
        impact: 'i',
        description: 'd',
        acceptance: ['one'],
      });
      writer.design(
        'DEV-new',
        { size: 'small', scope: ['src/'], plan: 'plan', topic: 'synthetic', brief: 'brief' },
        'request review',
      );
      writer.close();
      await Promise.resolve();
      expect((await reads.approvals(false)).map((item) => item.id)).toEqual(['DEV-new']);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('lists only the fields the panel list reads, and the body stays a fraction of the full items', async () => {
    const { state, reads } = setup();
    const long = (label: string) => `${label} `.repeat(400);
    const full = (n: number): WorkItem =>
      ({
        id: `DEV-${n}`,
        title: `Item ${n} title`,
        kind: n % 50 === 0 ? 'mainline' : 'feature',
        status: n % 3 ? 'done' : 'ready',
        module: 'Panel',
        purpose: long('purpose'),
        impact: 'Short impact sentence.',
        description: long('description'),
        acceptance: [{ id: 'c1', check: 'code', text: long('condition') }],
        dependencies: ['DEV-1'],
        sources: ['docs/design/61-development-workflow.md'],
        authorizedBy: long('quote'),
        priority: 0,
        reason: long('reason'),
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
        testPaths: ['src/a.test.ts'],
        revision: 'a'.repeat(40),
        integratedRevision: null,
        design: { text: long('design') },
        pause:
          n === 2
            ? { kind: 'waiting-item', reason: long('why'), since: '2026-01-01T00:00:00.000Z', by: 'x' }
            : undefined,
        mainline: n % 50 === 0 ? undefined : 'DEV-50',
        rank: n % 50 === 0 ? 1 : undefined,
        moduleKey: 'panel',
        review: { summary: long('review') },
      }) as unknown as WorkItem;
    state.rows = Array.from({ length: 1000 }, (_, index) => full(index + 1));

    const list = await reads.list();
    expect(list).toHaveLength(1000);
    const allowed = new Set([
      'id',
      'title',
      'kind',
      'status',
      'module',
      'impact',
      'priority',
      'createdAt',
      'updatedAt',
      'pause',
      'mainline',
      'rank',
      'moduleKey',
      'purpose',
      'stage',
      'flags',
      'sentBack',
      'dependencies',
    ]);
    for (const entry of list) {
      for (const key of Object.keys(entry)) expect(allowed.has(key)).toBe(true);
    }
    expect(list[1].pause).toEqual({ kind: 'waiting-item' });
    expect(list.filter((entry) => 'purpose' in entry).every((entry) => entry.kind === 'mainline')).toBe(true);
    expect(JSON.stringify(list).length).toBeLessThan(JSON.stringify(state.rows).length / 20);
  });

  it('keeps unset optional fields absent from an entry', () => {
    const entry = listEntry({ id: 'DEV-x', kind: 'bug', purpose: 'p' } as unknown as WorkItem);
    expect(Object.keys(entry).sort()).toEqual(
      ['createdAt', 'id', 'impact', 'kind', 'module', 'priority', 'stage', 'status', 'title', 'updatedAt'].sort(),
    );
  });

  it('gives each entry its stage and flags without sending the executions', async () => {
    const unverified = 'b'.repeat(40);
    const base = {
      kind: 'bug',
      authorizedBy: '修吧',
      acceptance: [{ id: 'c1', check: 'code', text: 't', state: 'open' }],
    };
    const asked: string[] = [];
    const build: RunningBuild = {
      key: async () => 'build-1 head-1',
      contains: async (revision) => {
        asked.push(revision);
        if (revision === 'c'.repeat(40)) throw new Error('no build record');
        return revision === unverified;
      },
    };
    const { state, reads } = setup(Date.now, build);
    state.rows = [
      { ...base, id: 'DEV-todo', status: 'ready', revision: null },
      { ...base, id: 'DEV-review', status: 'awaiting-verification', revision: unverified },
      { ...base, id: 'DEV-same', status: 'awaiting-verification', revision: unverified },
      { ...base, id: 'DEV-unknown', status: 'awaiting-verification', revision: 'c'.repeat(40) },
      {
        ...base,
        id: 'DEV-merge',
        status: 'awaiting-integration',
        revision: 'd'.repeat(40),
        verificationRevision: 'd'.repeat(40),
      },
      { ...base, id: 'DEV-done', status: 'done', revision: unverified },
    ] as unknown as WorkItem[];
    state.executions = [
      { id: 'e1', itemId: 'DEV-todo', role: 'implementation', status: 'running' },
      { id: 'e2', itemId: 'DEV-done', role: 'verification', status: 'completed', report: { verdict: 'fail' } },
    ] as unknown as WorkExecution[];
    const first = await reads.list();
    expect(first.find((entry) => entry.id === 'DEV-review')?.flags).toBeUndefined();
    await reads.buildSettled();

    const list = await reads.list();
    const byId = new Map(list.map((entry) => [entry.id, entry]));
    expect(byId.get('DEV-todo')).toMatchObject({ stage: 'todo', flags: ['running'] });
    expect(byId.get('DEV-review')).toMatchObject({ stage: 'review', flags: ['merged-unverified'] });
    expect(byId.get('DEV-unknown')?.stage).toBe('review');
    expect(byId.get('DEV-unknown')?.flags).toBeUndefined();
    expect(byId.get('DEV-merge')?.stage).toBe('mergeable');
    expect(byId.get('DEV-done')).toMatchObject({ stage: 'done' });
    expect(byId.get('DEV-done')?.flags).toBeUndefined();
    expect(asked.sort()).toEqual([unverified, 'c'.repeat(40), 'c'.repeat(40)].sort());
    expect(JSON.stringify(list)).not.toContain('"executions"');

    const detail = await reads.detail('DEV-todo');
    expect(detail?.stage).toEqual({ stage: 'todo', flags: ['running'], sentBack: 0 });
  });

  it('keeps build answers for the same build and asks again after a deploy', async () => {
    let clock = 0;
    let key = 'build-1 head-1';
    let calls = 0;
    const build: RunningBuild = {
      key: async () => key,
      contains: async () => {
        calls += 1;
        return true;
      },
    };
    const { state, reads } = setup(() => clock, build);
    state.rows = [
      {
        id: 'DEV-r',
        kind: 'bug',
        status: 'awaiting-verification',
        authorizedBy: 'x',
        revision: 'e'.repeat(40),
        acceptance: [{ id: 'c1', check: 'code', text: 't', state: 'open' }],
      },
    ] as unknown as WorkItem[];
    await reads.list();
    await reads.buildSettled();
    expect(calls).toBe(1);
    for (let i = 0; i < 3; i++) {
      clock += LIST_FRESH_MS + 1;
      reads.invalidate();
      expect((await reads.list())[0].flags).toEqual(['merged-unverified']);
      await reads.buildSettled();
    }
    expect(calls).toBe(1);
    key = 'build-2 head-2';
    clock += 60_000;
    reads.invalidate();
    await reads.list();
    await reads.buildSettled();
    expect(calls).toBe(2);
  });

  it('gives up on a build check after the time limit and asks again on a later read', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      let hang = true;
      const build: RunningBuild = {
        key: async () => 'k',
        contains: () => {
          calls += 1;
          return hang ? new Promise<boolean>(() => {}) : Promise.resolve(true);
        },
      };
      const onChange = vi.fn();
      const answers = createBuildAnswers(build, { now: () => 0, keyMs: 10_000, onChange, timeoutMs: 1_000 });
      const revision = 'e'.repeat(40);
      expect(answers.lookup(revision)).toBe(false);
      const settled = answers.settled();
      await vi.advanceTimersByTimeAsync(1_000);
      await settled;
      expect(calls).toBe(1);
      hang = false;
      expect(answers.lookup(revision)).toBe(false);
      await answers.settled();
      expect(calls).toBe(2);
      expect(answers.lookup(revision)).toBe(true);
      expect(onChange).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks again after a failed check instead of keeping it as not in the build', async () => {
    let fail = true;
    const build: RunningBuild = {
      key: async () => 'k',
      contains: async () => {
        if (fail) throw new Error('git failed');
        return true;
      },
    };
    const answers = createBuildAnswers(build, { now: () => 0, keyMs: 10_000, onChange: () => {} });
    const revision = 'e'.repeat(40);
    answers.lookup(revision);
    await answers.settled();
    fail = false;
    expect(answers.lookup(revision)).toBe(false);
    await answers.settled();
    expect(answers.lookup(revision)).toBe(true);
  });

  it('does not queue a commit again while its check is still running', async () => {
    let release!: (value: boolean) => void;
    let calls = 0;
    const build: RunningBuild = {
      key: async () => 'k',
      contains: () => {
        calls += 1;
        return new Promise<boolean>((resolve) => {
          release = resolve;
        });
      },
    };
    const answers = createBuildAnswers(build, { now: () => 0, keyMs: 10_000, onChange: () => {} });
    const revision = 'e'.repeat(40);
    answers.lookup(revision);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toBe(1);
    for (let i = 0; i < 3; i++) answers.lookup(revision);
    release(true);
    await answers.settled();
    expect(calls).toBe(1);
    expect(answers.lookup(revision)).toBe(true);
  });

  it('reads pending confirmations through the asynchronous build check and fails when it fails', async () => {
    const asked: string[] = [];
    let broken = false;
    const build: RunningBuild = {
      key: async () => 'k',
      contains: async (revision) => {
        if (broken) throw new Error('no build record');
        asked.push(revision);
        return true;
      },
    };
    const { state, reads } = setup(Date.now, build);
    state.rows = [
      {
        id: 'DEV-live',
        title: 'live',
        kind: 'bug',
        status: 'follow-up',
        updatedAt: '2026-01-01T00:00:00.000Z',
        integratedRevision: 'f'.repeat(40),
        acceptance: [{ id: 'c1', check: 'user', text: 't', label: 'l', state: 'open' }],
      },
    ] as unknown as WorkItem[];
    const rows = await reads.confirmations();
    expect(rows.map((entry) => entry.itemId)).toEqual(['DEV-live']);
    expect(asked).toEqual(['f'.repeat(40)]);
    broken = true;
    reads.invalidate();
    const later = setup(Date.now, build);
    later.state.rows = state.rows;
    await expect(later.reads.confirmations()).rejects.toThrow('no build record');
  });

  it('answers a read at once while a build check hangs, and treats a failing key as no build', async () => {
    const hanging: RunningBuild = { key: async () => 'k', contains: () => new Promise<boolean>(() => {}) };
    const { state, reads } = setup(Date.now, hanging);
    state.rows = [
      {
        id: 'DEV-r',
        kind: 'bug',
        status: 'awaiting-verification',
        authorizedBy: 'x',
        revision: 'e'.repeat(40),
        acceptance: [{ id: 'c1', check: 'code', text: 't', state: 'open' }],
      },
    ] as unknown as WorkItem[];
    expect((await reads.list())[0].stage).toBe('review');
    reads.invalidate();
    expect((await reads.list())[0].flags).toBeUndefined();

    let contains = 0;
    const broken = setup(Date.now, {
      key: async () => {
        throw new Error('git missing');
      },
      contains: async () => {
        contains += 1;
        return true;
      },
    });
    broken.state.rows = state.rows;
    expect((await broken.reads.list())[0].flags).toBeUndefined();
    await broken.reads.buildSettled();
    expect(contains).toBe(0);
  });
});
