import { describe, expect, it } from 'vitest';
import { buildGroupedView, type GroupedView } from './groups.js';
import { buildMainlineView } from './mainlines.js';
import type { ItemScope, ReviewVerdict, WorkExecution, WorkItem } from './types.js';

const NOW = Date.parse('2026-10-23T00:00:00.000Z');

function workItem(id: string, extra: Partial<WorkItem> = {}): WorkItem {
  return {
    id,
    title: `title ${id}`,
    kind: 'bug',
    status: 'ready',
    module: 'free text',
    purpose: 'p',
    impact: 'i',
    description: 'd',
    acceptance: [{ id: 'c1', text: 'a', check: 'code', state: 'open' }],
    dependencies: [],
    sources: [],
    authorizedBy: 'owner',
    priority: 0,
    reason: null,
    createdAt: '2026-10-20T00:00:00.000Z',
    updatedAt: '2026-10-20T00:00:00.000Z',
    testPaths: [],
    revision: null,
    integratedRevision: null,
    ...extra,
  };
}
const mainline = (id: string, extra: Partial<WorkItem> = {}) =>
  workItem(id, { kind: 'mainline', title: `mainline ${id}`, ...extra });
function review(verdict: ReviewVerdict, duplicateOf?: string): WorkItem['review'] {
  return {
    verdict,
    summary: 's',
    evidence: ['e'],
    ...(duplicateOf ? { duplicateOf } : {}),
    revision: null,
    reviewedAt: '2026-10-22T00:00:00.000Z',
    reviewer: { agent: 'a', session: 'claude-1789500000000-x1' },
  };
}
const ids = (view: GroupedView) => ({
  mainlines: view.mainlines.map((group) => [group.id, group.rows.map((entry) => entry.id)]),
  modules: view.modules.map((group) => [group.moduleKey, group.rows.map((entry) => entry.id)]),
});
const rowOf = (view: GroupedView, id: string) =>
  [...view.mainlines, ...view.modules].flatMap((group) => group.rows).find((entry) => entry.id === id)!;

describe('buildGroupedView', () => {
  it('groups items by their tree root and names the roots each module group starts from', () => {
    const view = buildGroupedView(
      [
        mainline('ML'),
        workItem('MID', { parent: 'ML', mainline: 'ML' }),
        workItem('LEAF', { parent: 'MID', mainline: 'ML' }),
        workItem('GONE', { parent: 'MID', mainline: 'ML', status: 'withdrawn' }),
        workItem('SIDE', { parent: 'ML', mainline: 'ML' }),
        workItem('TOP', { moduleKey: '30-chronicle' }),
        workItem('UNDER', { parent: 'TOP', moduleKey: '65-weather', createdAt: '2026-10-01T00:00:00.000Z' }),
        workItem('ORPHAN', { parent: 'GONE2' }),
        workItem('GONE2', { status: 'done' }),
      ],
      new Map(),
      NOW,
    );
    expect(view.mainlines[0].rows.map((entry) => entry.id).sort()).toEqual(['LEAF', 'MID', 'SIDE']);
    expect(view.modules.map((group) => [group.moduleKey, group.roots, group.rows.map((entry) => entry.id)])).toEqual([
      ['30-chronicle', ['TOP'], ['UNDER', 'TOP']],
      [null, ['GONE2'], ['ORPHAN']],
    ]);
    expect(view.modules[0].oldestDays).toBe(22);
  });

  it('retains the original module and impact for the search contract', () => {
    const view = buildGroupedView(
      [workItem('SEARCH', { module: 'module-only-key', impact: 'impact-only-key' })],
      new Map(),
      NOW,
    );
    expect(rowOf(view, 'SEARCH')).toMatchObject({ module: 'module-only-key', impact: 'impact-only-key' });
  });
  it('puts mainline members under their mainline in rank order and the rest under modules, each item once', () => {
    const items = [
      mainline('M2', { rank: 2 }),
      mainline('MU', { createdAt: '2026-09-01T00:00:00.000Z' }),
      mainline('M1', { rank: 1 }),
      mainline('MDONE', { rank: 3, status: 'done' }),
      workItem('A', { mainline: 'M2' }),
      workItem('B', { mainline: 'M1' }),
      workItem('C', { mainline: 'MU' }),
      workItem('D', { mainline: 'MDONE', moduleKey: 'chronicle' }),
      workItem('E', { moduleKey: 'chronicle', createdAt: '2026-08-01T00:00:00.000Z' }),
      workItem('F', { moduleKey: 'web-panel' }),
      workItem('G'),
      workItem('H', { moduleKey: 'web-panel', status: 'done' }),
    ];
    const view = buildGroupedView(items, new Map(), NOW);
    expect(ids(view)).toEqual({
      mainlines: [
        ['M1', ['B']],
        ['M2', ['A']],
        ['MU', ['C']],
      ],
      modules: [
        ['chronicle', ['E', 'D']],
        ['web-panel', ['F']],
        [null, ['G']],
      ],
    });
    expect(view.total).toBe(7);
    const counted = [...view.mainlines, ...view.modules].reduce((sum, group) => sum + group.rows.length, 0);
    expect(counted).toBe(view.total);
  });

  it('orders module groups by size, keeps unassigned last, and lists the oldest item first', () => {
    const items = [
      workItem('S1', { moduleKey: 'storage' }),
      workItem('C1', { moduleKey: 'chronicle', createdAt: '2026-10-01T00:00:00.000Z' }),
      workItem('C2', { moduleKey: 'chronicle', createdAt: '2026-09-01T00:00:00.000Z' }),
      workItem('N1', { createdAt: '2026-07-01T00:00:00.000Z' }),
      workItem('N2'),
      workItem('N3'),
    ];
    const view = buildGroupedView(items, new Map(), NOW);
    expect(view.modules.map((group) => group.moduleKey)).toEqual(['chronicle', 'storage', null]);
    expect(view.modules[0].rows.map((entry) => entry.id)).toEqual(['C2', 'C1']);
    expect(view.modules[0].oldestDays).toBe(52);
    expect(view.modules[2].oldestDays).toBe(114);
  });

  it('keeps dependency order inside a mainline and offers reviewed items as next like any other', () => {
    const items = [
      mainline('M1', { rank: 1 }),
      workItem('STALE', { mainline: 'M1', review: review('stale') }),
      workItem('DUP', { mainline: 'M1', review: review('duplicate-candidate', 'X') }),
      workItem('LATER', { mainline: 'M1', dependencies: ['FIRST'], createdAt: '2026-10-01T00:00:00.000Z' }),
      workItem('FIRST', { mainline: 'M1', createdAt: '2026-10-21T00:00:00.000Z' }),
    ];
    const actionable = new Map<string, WorkExecution['role']>([
      ['STALE', 'implementation'],
      ['DUP', 'implementation'],
      ['FIRST', 'implementation'],
    ]);
    const group = buildGroupedView(items, actionable, NOW).mainlines[0];
    expect(group.rows.map((entry) => entry.id).indexOf('FIRST')).toBeLessThan(
      group.rows.map((entry) => entry.id).indexOf('LATER'),
    );
    expect(group.next).toEqual({ id: 'DUP', title: 'title DUP', role: 'implementation' });
    expect(group.rows.find((entry) => entry.id === 'STALE')).toMatchObject({ candidate: true, verdict: 'stale' });
    expect(group.rows.find((entry) => entry.id === 'DUP')).toMatchObject({
      candidate: true,
      verdict: 'duplicate-candidate',
      duplicateOf: 'X',
    });
  });

  it('keeps a stale item as the next step and in progress, matching the mainline view', () => {
    const items = [
      mainline('M1', { rank: 1 }),
      workItem('STALE', { mainline: 'M1', review: review('stale') }),
      workItem('DONE', { mainline: 'M1', status: 'done' }),
    ];
    const actionable = new Map<string, WorkExecution['role']>([['STALE', 'implementation']]);
    const group = buildGroupedView(items, actionable, NOW).mainlines[0];
    expect(group.next).toEqual({ id: 'STALE', title: 'title STALE', role: 'implementation' });
    const entry = buildMainlineView(items, actionable).mainlines[0];
    expect(entry.next).toMatchObject({ id: 'STALE', verdict: 'stale' });
    expect(entry.progress).toBe('in-progress');
  });

  it.each<[ItemScope | undefined, ReviewVerdict | undefined, boolean]>([
    ['system', 'current', true],
    ['system', undefined, false],
    ['system', 'needs-repro', false],
    ['system', 'stale', false],
    ['module', 'current', false],
    [undefined, 'current', false],
  ])('scope %s with review %s marks affectsSystem=%s', (scope, verdict, expected) => {
    const view = buildGroupedView(
      [workItem('S', { ...(scope ? { scope } : {}), ...(verdict ? { review: review(verdict) } : {}) })],
      new Map(),
      NOW,
    );
    expect(rowOf(view, 'S').affectsSystem).toBe(expected);
  });

  it('omits an open mainline that has no open members and reports item age', () => {
    const items = [
      mainline('M1', { rank: 1 }),
      workItem('DONE', { mainline: 'M1', status: 'done' }),
      workItem('OLD', { createdAt: '2026-09-01T00:00:00.000Z' }),
    ];
    const view = buildGroupedView(items, new Map(), NOW);
    expect(view.mainlines).toEqual([]);
    expect(rowOf(view, 'OLD').ageDays).toBe(52);
  });
});
