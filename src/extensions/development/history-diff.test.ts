import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { foldRows, historyRow, materialize, type StoredHistoryRow } from './history-diff.js';
import { WorkStore } from './store.js';
import type { NewWorkItem, WorkExecution, WorkItem } from './types.js';

const meta = (at: string) => ({ at, from: null, to: 'proposed' as const, reason: null });
const base = (id: string, overrides: Partial<NewWorkItem> = {}): NewWorkItem => ({
  id,
  title: `item ${id}`,
  kind: 'bug',
  module: 'workflow',
  purpose: 'keep replies flowing',
  impact: 'replies stall',
  description: 'details '.repeat(200),
  acceptance: ['replies arrive', 'drafts are replaced', { text: 'live', check: 'production', via: '/api/x' }],
  ...overrides,
});

it('stores only what changed and folds back to each item byte for byte', () => {
  const first = {
    id: 'A',
    title: 'one',
    description: 'long '.repeat(500),
    gone: 'x',
    undefinedField: undefined,
    acceptance: [
      { id: 'c1', text: 'one', state: 'open' },
      { id: 'c2', text: 'two', state: 'open' },
    ],
  } as unknown as WorkItem;
  const second = {
    id: 'A',
    title: 'two',
    description: first.description,
    acceptance: [
      { id: 'c1', text: 'one', state: 'open' },
      { id: 'c2', text: 'two', state: 'met', evidence: { text: 'ok' } },
    ],
    added: 1,
  } as unknown as WorkItem;
  const rows: StoredHistoryRow[] = [historyRow(null, first, meta('t1')), historyRow(first, second, meta('t2'))];
  expect(rows[1]).toMatchObject({ v: 2, set: { title: 'two', added: 1 }, acceptance: ['c1', expect.any(Object)] });
  expect(JSON.stringify(rows[1]).length).toBeLessThan(JSON.stringify(second).length / 5);
  const states = materialize(rows).map((row) => JSON.stringify(row.snapshot));
  expect(states).toEqual([JSON.stringify(first), JSON.stringify(second)]);
  expect(JSON.stringify(foldRows(rows))).toBe(JSON.stringify(second));
});

it('folds rows that still carry whole items between diffs, and rows that recorded nothing', () => {
  const one = { id: 'B', title: 'one', acceptance: [] } as unknown as WorkItem;
  const two = { ...one, title: 'two' } as WorkItem;
  const three = { ...two, title: 'three' } as WorkItem;
  const rows: StoredHistoryRow[] = [
    { ...meta('t1'), snapshot: one },
    { ...meta('t2') },
    { ...meta('t3'), snapshot: two },
    historyRow(two, three, meta('t4')),
  ];
  const materialized = materialize(rows);
  expect(materialized.map((row) => row.snapshot?.title)).toEqual(['one', undefined, 'two', 'three']);
});

let directory: string;
let file: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'history-diff-'));
  file = path.join(directory, 'development.sqlite');
});
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

function seed() {
  const store = new WorkStore(file);
  store.create(base('OLD'));
  const pending = store.design(
    'OLD',
    { size: 'small', brief: 'Do it.', scope: ['src/'], plan: 'plan', topic: 'old' },
    'request review',
  );
  store.decideApproval('OLD', pending.approval!.id, 'approved', 'owner');
  store.recordSession({ id: 'codex-1789500000021-diff', tool: 'codex', cwd: directory, branch: 'main' });
  const execution = store.claim({
    itemId: 'OLD',
    role: 'implementation',
    agent: 'worker',
    session: 'codex-1789500000021-diff',
    topic: 'old',
    worktree: directory,
  });
  store.finish(execution.id, {
    summary: 'done',
    changes: ['a'],
    evidence: ['b'],
    remaining: [],
    revision: 'a'.repeat(40),
    usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1 },
  });
  for (let index = 0; index < 5; index += 1)
    store.amend('OLD', { ...base('OLD'), title: `renamed ${index}` }, `rename ${index}`);
  store.close();
  const db = new Database(file);
  const rows = db
    .prepare("SELECT rowid AS rowid,payload FROM work_history WHERE item_id='OLD' ORDER BY rowid")
    .all() as Array<{
    rowid: number;
    payload: string;
  }>;
  const materialized = materialize(rows.map((row) => JSON.parse(row.payload) as StoredHistoryRow));
  rows.forEach((row, index) =>
    db.prepare('UPDATE work_history SET payload=? WHERE rowid=?').run(JSON.stringify(materialized[index]), row.rowid),
  );
  const stored = JSON.parse(
    (db.prepare('SELECT payload FROM work_executions WHERE id=?').get(execution.id) as { payload: string }).payload,
  ) as WorkExecution;
  const { itemAt, ...rest } = stored;
  const atClaim = materialized[itemAt!.seq - 1].snapshot!;
  const itemSnapshot = { ...atClaim, status: 'ready', updatedAt: '2000-01-01T00:00:00.000Z' };
  db.prepare('UPDATE work_executions SET payload=? WHERE id=?').run(
    JSON.stringify({ ...rest, itemSnapshot }),
    execution.id,
  );
  db.close();
  return { executionId: execution.id, itemSnapshot, rowCount: rows.length };
}

it('previews, then rewrites history as diffs after a backup without changing what any reader sees', () => {
  const { executionId, itemSnapshot, rowCount } = seed();
  let store = new WorkStore(file);
  const before = {
    entries: Array.from({ length: rowCount }, (_, index) =>
      JSON.stringify(store.historyEntry('OLD', index + 1, { item: true })),
    ),
    page: store.historyEntries('OLD', { limit: 50 }),
    approvals: store.approvals(true),
    view: store.view('OLD'),
  };
  const preview = store.historyCompaction();
  expect(preview).toMatchObject({
    items: 1,
    rows: rowCount,
    rewritten: rowCount,
    exact: true,
    mismatches: [],
    executions: { withSnapshot: 1, matched: 1, unmatched: 0 },
  });
  expect(preview.bytesAfter).toBeLessThan(preview.bytesBefore / 3);
  expect(store.historyCompaction()).toEqual(preview);
  expect(() => store.compactHistory({ approvedBy: '' })).toThrow(/approvedBy/);

  const applied = store.compactHistory({ approvedBy: 'user: compact it' });
  expect(applied).toMatchObject({ rewritten: rowCount, exact: true, vacuum: 'done' });
  expect(fs.existsSync(applied.backupPath!)).toBe(true);
  store.close();

  store = new WorkStore(file);
  const after = {
    entries: Array.from({ length: rowCount }, (_, index) =>
      JSON.stringify(store.historyEntry('OLD', index + 1, { item: true })),
    ),
    page: store.historyEntries('OLD', { limit: 50 }),
    approvals: store.approvals(true),
    view: store.view('OLD'),
  };
  expect(after).toEqual(before);
  const history = store.get('OLD').history!;
  expect(history.every((entry) => !('snapshot' in entry))).toBe(true);
  expect(history.at(-1)).toMatchObject({ reason: 'rename 4', changed: expect.arrayContaining(['title']) });
  const execution = store.executionView(executionId, { item: true }) as { itemAt?: unknown; item: WorkItem };
  expect(execution.itemAt).toMatchObject({ seq: expect.any(Number) });
  const { updatedAt: _a, status: _s, ...expected } = itemSnapshot;
  const { updatedAt: _b, status: _t, ...restored } = execution.item;
  expect(restored).toEqual(expected);
  expect(store.historyCompaction()).toMatchObject({ rewritten: 0, executions: { withSnapshot: 0 } });
  expect(store.compactHistory({ approvedBy: 'again' })).toMatchObject({ backupPath: null, vacuum: 'not needed' });
  store.close();
});
