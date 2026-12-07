import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { verificationStats, type StatsExecution, type taskView } from './agent-views.js';
import { WorkStore } from './store.js';
import type { NewWorkItem } from './types.js';

const base = (id: string, overrides: Partial<NewWorkItem> = {}): NewWorkItem => ({
  id,
  title: `item ${id}`,
  kind: 'bug',
  module: 'workflow',
  purpose: 'keep replies flowing',
  impact: 'replies stall',
  description: 'details',
  acceptance: ['replies arrive'],
  ...overrides,
});

let directory: string;
let store: WorkStore;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-views-'));
  store = new WorkStore(path.join(directory, 'development.sqlite'));
});
afterEach(() => {
  store.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

it('finds open items by every term, title matches first, a page at a time', () => {
  for (let index = 0; index < 25; index += 1) store.create(base(`BULK-${index}`));
  store.create(base('TITLE', { title: 'Telegram draft reply stalls' }));
  store.create(base('BODY', { description: 'The telegram draft is never replaced after the turn' }));
  store.create(base('HALF', { title: 'Telegram photo upload' }));
  store.create(base('CLOSED', { title: 'Telegram draft retired' }));
  store.transition('CLOSED', 'withdrawn', 'gone', undefined, 'obsolete');

  const found = store.find({ query: 'telegram DRAFT' });
  expect(found.total).toBe(2);
  expect(found.items.map((item) => item.id)).toEqual(['TITLE', 'BODY']);
  expect(found.items[0].hit).toBeUndefined();
  expect(found.items[1].hit).toContain('telegram draft');
  expect(Object.keys(found.items[0]).sort()).toEqual(['id', 'kind', 'module', 'stage', 'status', 'title', 'updated']);
  expect(store.find({ query: 'telegram draft', closed: true }).total).toBe(3);

  const first = store.find();
  expect(first.items).toHaveLength(10);
  expect(first.total).toBe(28);
  const second = store.find({ cursor: first.nextCursor });
  expect(second.items.map((item) => item.id)).not.toContain(first.items[0].id);
  expect(store.find({ cursor: '20', limit: 50 }).nextCursor).toBeUndefined();
  expect(store.find({ limit: 500 }).items).toHaveLength(28);
  expect(() => store.find({ limit: 0 })).toThrow(/limit/);
});

it('shows what to do on an item within its bound and reads each part in full on request', () => {
  const long = 'x'.repeat(20_000);
  store.create(
    base('BIG', {
      description: long,
      acceptance: ['first', 'second', { text: 'live', check: 'production', via: '/api/x' }],
    }),
  );
  store.design(
    'BIG',
    { size: 'small', brief: 'Fix it.', scope: ['src/'], plan: long, topic: 'big' },
    'owner',
    'user: fix it',
  );
  for (let index = 0; index < 30; index += 1) {
    store.pause('BIG', { kind: 'waiting-user', reason: `wait ${index} ${long}`, by: 'agent' });
    store.unpause('BIG', 'back');
  }

  const view = store.view('BIG') as ReturnType<typeof taskView>;
  expect(size(view)).toBeLessThan(8 * 1024);
  expect(view.item.description).toContain('truncated: 1500 of 20000 chars');
  expect(view.conditions.open.map((condition) => condition.id)).toEqual(['c1', 'c2', 'c3']);
  expect(view.design?.plan).toContain('truncated');
  expect(view.authorization).toEqual({ authorized: true, by: 'user: fix it' });
  expect(view.history.total).toBeGreaterThan(60);
  expect(view.more).toContain('pnpm workflow work-items show --id BIG --part description');

  expect((store.view('BIG', 'description') as { description: string }).description).toBe(long);
  expect((store.view('BIG', 'design') as { design: { plan: string } }).design.plan).toBe(long);
  expect((store.view('BIG', 'conditions') as { conditions: unknown[] }).conditions).toHaveLength(3);
});

it('traces history a page at a time and recovers each change and the item as it was', () => {
  store.create(base('TRACE', { acceptance: ['one', 'two'] }));
  store.amend('TRACE', { ...base('TRACE'), title: 'renamed', acceptance: ['one', 'two'] }, 'clearer title');
  store.design(
    'TRACE',
    { size: 'small', brief: 'Do it.', scope: ['src/'], plan: 'plan', topic: 'trace' },
    'owner',
    'user',
  );

  const page = store.historyEntries('TRACE', { limit: 2 });
  expect(page.total).toBe(3);
  expect(page.items.map((entry) => entry.seq)).toEqual([3, 2]);
  expect(page.items[1]).toMatchObject({ reason: 'clearer title', changed: expect.arrayContaining(['title']) });
  expect(page.items[1].changed).not.toContain('updatedAt');
  expect(store.historyEntries('TRACE', { cursor: page.nextCursor }).items).toMatchObject([{ seq: 1, created: true }]);

  expect((store.historyEntry('TRACE', 2) as { changes: unknown[] }).changes).toContainEqual({
    field: 'title',
    before: 'item TRACE',
    after: 'renamed',
  });
  expect(store.historyEntry('TRACE', 2, { field: 'title' })).toEqual({
    seq: 2,
    field: 'title',
    before: 'item TRACE',
    after: 'renamed',
  });
  expect((store.historyEntry('TRACE', 1, { item: true }) as { item: { title: string } }).item.title).toBe('item TRACE');
  expect(() => store.historyEntry('TRACE', 9)).toThrow(/seq must be between 1 and 3/);
  expect(() => store.historyEntries('MISSING')).toThrow(/Unknown work item: MISSING/);
});

it('lists executions as summaries and returns one report without the item snapshot unless asked', () => {
  store.create(base('RUN'));
  store.design('RUN', { size: 'small', brief: 'Do it.', scope: ['src/'], plan: 'plan', topic: 'run' }, 'owner', 'user');
  store.recordSession({ id: 'codex-1789500000001-views', tool: 'codex', cwd: directory, branch: 'main' });
  const execution = store.claim({
    itemId: 'RUN',
    role: 'implementation',
    agent: 'worker',
    session: 'codex-1789500000001-views',
    topic: 'run',
    worktree: directory,
  });
  store.finish(execution.id, {
    summary: 'done '.repeat(200),
    changes: ['store'],
    evidence: ['test'],
    remaining: [],
    revision: 'a'.repeat(40),
    usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1 },
  });

  const page = store.executionPage('RUN');
  expect(page.items).toMatchObject([{ id: execution.id, status: 'completed' }]);
  expect(page.items[0].summary).toContain('truncated');
  const full = store.executionView(execution.id) as Record<string, unknown>;
  expect(full).not.toHaveProperty('itemSnapshot');
  expect((full.report as { summary: string }).summary).toBe('done '.repeat(200));
  expect((store.executionView(execution.id, { item: true }) as { item: { id: string } }).item.id).toBe('RUN');
});

const run = (
  itemId: string,
  role: StatsExecution['role'],
  verdict: StatsExecution['verdict'],
  startedAt: string,
  retracted = false,
): StatsExecution => ({ itemId, role, status: verdict ? 'completed' : 'expired', verdict, retracted, startedAt });

it('counts verification rounds, first-round passes and verifications after a pass across the store', () => {
  const stats = verificationStats(
    [
      { id: 'A', kind: 'bug' },
      { id: 'B', kind: 'feature' },
      { id: 'C', kind: 'bug' },
      { id: 'D', kind: 'debt' },
    ],
    [
      run('A', 'implementation', null, '2026-10-01T00:00:00Z'),
      run('A', 'verification', 'fail', '2026-10-02T00:00:00Z'),
      run('B', 'verification', 'pass', '2026-11-01T00:00:00Z'),
      run('A', 'implementation', null, '2026-10-03T00:00:00Z'),
      run('A', 'verification', 'pass', '2026-10-04T00:00:00Z'),
      run('A', 'verification', 'pass', '2026-10-05T00:00:00Z'),
      run('A', 'implementation', null, '2026-10-06T00:00:00Z'),
      run('A', 'verification', 'pass', '2026-10-07T00:00:00Z'),
      run('C', 'verification', null, '2026-11-02T00:00:00Z'),
      run('C', 'verification', 'pass', '2026-11-03T00:00:00Z', true),
      run('D', 'implementation', null, '2026-11-04T00:00:00Z'),
    ],
  );
  expect(stats).toMatchObject({
    items: 4,
    verifiedItems: 3,
    verifications: 7,
    outcomes: { pass: 4, fail: 1, none: 2 },
    rounds: [
      { rounds: 1, items: 1 },
      { rounds: 2, items: 1 },
      { rounds: 4, items: 1 },
    ],
    threeOrMore: { items: 1, share: 0.333 },
    mostRounds: { rounds: 4, items: ['A'] },
    firstPass: { items: 2, passed: 1, rate: 0.5 },
    afterPass: { verifications: 2, withoutImplementation: 1 },
    byMonth: [
      { month: '2026-10', items: 1, verifications: 4, threeOrMore: 1, firstPassRate: 0 },
      { month: '2026-11', items: 2, verifications: 3, threeOrMore: 0, firstPassRate: 1 },
    ],
  });
  expect(stats.byKind).toEqual([
    { kind: 'bug', items: 2, verifications: 6, threeOrMore: 1, firstPassRate: 0 },
    { kind: 'feature', items: 1, verifications: 1, threeOrMore: 0, firstPassRate: 1 },
  ]);
});

it('reads the statistics from the database and looks up executions by item through an index', () => {
  store.create(base('RUN'));
  store.design('RUN', { size: 'small', brief: 'Do it.', scope: ['src/'], plan: 'plan', topic: 'run' }, 'owner', 'user');
  store.recordSession({ id: 'codex-1789500000002-views', tool: 'codex', cwd: directory, branch: 'main' });
  const execution = store.claim({
    itemId: 'RUN',
    role: 'implementation',
    agent: 'worker',
    session: 'codex-1789500000002-views',
    topic: 'run',
    worktree: directory,
  });
  expect(store.stats()).toMatchObject({ items: 1, verifiedItems: 0, verifications: 0, rounds: [] });
  expect(execution.status).toBe('running');
  const db = new Database(path.join(directory, 'development.sqlite'), { readonly: true });
  const plan = db
    .prepare('EXPLAIN QUERY PLAN SELECT payload FROM work_executions WHERE item_id=? ORDER BY rowid')
    .all('RUN') as Array<{ detail: string }>;
  db.close();
  expect(plan.map((row) => row.detail).join(' ')).toContain('USING INDEX work_executions_item');
});
