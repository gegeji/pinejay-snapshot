import { describe, expect, it } from 'vitest';
import { ItemForest, closedKey, siblingOrder, type TreeEntry, type TreeRow } from './tree-rows.js';
import type { ItemStatus } from './types.js';

let clock = 0;
const entry = (
  id: string,
  parent?: string,
  status: ItemStatus = 'ready',
  extra: Partial<TreeEntry> = {},
): TreeEntry => ({
  id,
  parent,
  status,
  kind: parent ? 'feature' : 'mainline',
  priority: 0,
  createdAt: `2026-11-01T00:00:${String(clock++).padStart(2, '0')}Z`,
  ...extra,
});

const shape = (rows: TreeRow<TreeEntry>[]) =>
  rows.map((row) =>
    row.type === 'closed'
      ? `${'  '.repeat(row.depth)}[closed ${row.count}] last=${row.last} rails=${row.rails.join(',')}`
      : `${'  '.repeat(row.depth)}${row.entry.id}${row.context ? ' (context)' : ''} last=${row.last} rails=${row.rails.join(',')}`,
  );

describe('item tree rows', () => {
  const forest = () => {
    clock = 0;
    return new ItemForest([
      entry('M'),
      entry('a', 'M'),
      entry('a1', 'a'),
      entry('a2', 'a', 'done'),
      entry('b', 'M', 'done'),
      entry('b1', 'b'),
      entry('c', 'M', 'withdrawn'),
      entry('d', 'M'),
    ]);
  };

  it('keeps real depth and hangs open items under a closed parent shown as context', () => {
    const rows = forest().subtreeRows('M', { closed: 'fold' });
    expect(shape(rows)).toEqual([
      '  a last=false rails=',
      '    a1 last=false rails=true',
      '    [closed 1] last=true rails=true',
      '  b (context) last=false rails=',
      '    b1 last=true rails=true',
      '  d last=false rails=',
      '  [closed 1] last=true rails=',
    ]);
  });

  it('lists closed children in place when asked to, and hides them otherwise', () => {
    expect(shape(forest().subtreeRows('M', { closed: 'list' })).map((line) => line.trim().split(' ')[0])).toEqual([
      'a',
      'a1',
      'a2',
      'b',
      'b1',
      'c',
      'd',
    ]);
    expect(
      forest()
        .subtreeRows('M', { closed: 'hide' })
        .map((row) => row.key),
    ).toEqual(['a', 'a1', 'b', 'b1', 'd']);
  });

  it('starts a forest at depth zero with the root row first', () => {
    const rows = forest().forestRows([forest().byId.get('M')!], { closed: 'fold' });
    expect(rows[0]).toMatchObject({ type: 'item', key: 'M', depth: 0, rails: [] });
    expect(rows[1]).toMatchObject({ key: 'a', depth: 1, rails: [] });
    expect(rows.find((row) => row.key === 'a1')).toMatchObject({ depth: 2, rails: [true] });
  });

  it('gives every item the same depth whichever view builds it', () => {
    const tree = forest();
    const fromRoot = tree.forestRows([tree.byId.get('M')!], { closed: 'list' });
    const fromHeader = tree.subtreeRows('M', { closed: 'list' });
    const depthIn = (rows: TreeRow<TreeEntry>[]) =>
      Object.fromEntries(rows.filter((row) => row.type === 'item').map((row) => [row.key, row.depth]));
    const header = depthIn(fromHeader);
    for (const [id, depth] of Object.entries(depthIn(fromRoot))) if (id !== 'M') expect(header[id]).toBe(depth);
  });

  it('keeps ancestors of a search match as context and drops unrelated branches', () => {
    const rows = forest().subtreeRows('M', { closed: 'fold', include: (item) => item.id === 'b1' });
    expect(rows.map((row) => [row.key, row.type === 'item' && row.context])).toEqual([
      ['b', true],
      ['b1', false],
    ]);
  });

  it('folds by key and depth', () => {
    const rows = forest().subtreeRows('M', {
      closed: 'fold',
      isOpen: (key) => key === closedKey('M') || (key !== 'a' && !key.startsWith('closed:')),
    });
    expect(rows.map((row) => row.key)).toEqual(['a', 'b', 'b1', 'd', closedKey('M'), 'c']);
    expect(rows.find((row) => row.key === closedKey('M'))).toMatchObject({ last: false });
    expect(rows.at(-1)).toMatchObject({ key: 'c', last: true });
  });

  it('orders siblings by dependency, then priority, then registration', () => {
    clock = 0;
    const first = entry('first', 'M');
    const later = entry('later', 'M', 'ready', { dependencies: ['first'] });
    const urgent = entry('urgent', 'M', 'ready', { priority: 2, dependencies: ['later'] });
    const plain = entry('plain', 'M');
    expect(siblingOrder([urgent, plain, later, first]).map((item) => item.id)).toEqual([
      'first',
      'later',
      'urgent',
      'plain',
    ]);
  });
});
