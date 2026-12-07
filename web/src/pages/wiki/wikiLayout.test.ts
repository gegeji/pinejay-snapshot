import { afterEach, describe, expect, it } from 'vitest';

import {
  __clearLayoutCacheForTest,
  layoutMiniNetwork,
  layoutNetwork,
  MINI_MIN_WIDTH,
  miniCentreSize,
  miniPointSize,
  noteWidth,
  placeNotes,
  textWidth,
} from './wikiLayout';

afterEach(() => __clearLayoutCacheForTest());

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

const apart = (a: Box, b: Box) =>
  Math.abs(a.x - b.x) >= (a.width + b.width) / 2 || Math.abs(a.y - b.y) >= (a.height + b.height) / 2;

const LONG = [
  '东南亚铁路贷款的偿还条件',
  '央行外汇储备的构成变化',
  '跨境支付系统与美元清算',
  '出口定价里的汇率传导',
  '债务重组谈判里的中国角色',
  '老挝电力出口与电网互联',
  '湄公河水电站的环境争议',
  '人民币国际化的边界',
  '万象到昆明的货运量',
];
const LONG_LATIN = [
  'Railway loans in Southeast Asia',
  'Foreign exchange reserves mix',
  'Cross-border payments, USD',
  'Exchange rate pass-through',
  'Debt restructuring talks WWW',
  'Laos power exports and grid',
  'Mekong dam controversy MMM',
  'Limits of RMB internationalisation',
  'Vientiane–Kunming freight',
];
const SHORT = ['出口定价', '央行外汇储备', '东南亚铁路贷款', '跨境支付系统'];

function mini(width: number, height: number, centreTitle: string, titles: readonly string[], firsts = 5) {
  const labels = titles.map((title, index) => ({
    id: `nb_${index}`,
    ...miniPointSize(title),
    parent: index < firsts ? undefined : `nb_${(index - firsts) % firsts}`,
  }));
  const centreSize = miniCentreSize(centreTitle);
  const layout = layoutMiniNetwork({ width, height }, centreSize, labels);
  const centre = { ...layout.centre, height: centreSize.height };
  const points = labels
    .filter((label) => layout.points.has(label.id))
    .map((label) => ({ ...layout.points.get(label.id)!, id: label.id, height: label.height, full: label.width }));
  return { centre, points, labels };
}

function expectClear(width: number, height: number, centre: Box, points: readonly Box[]) {
  for (const [i, a] of points.entries()) {
    expect(apart(a, centre)).toBe(true);
    expect(a.x - a.width / 2).toBeGreaterThanOrEqual(0);
    expect(a.x + a.width / 2).toBeLessThanOrEqual(width);
    expect(a.y - a.height / 2).toBeGreaterThanOrEqual(0);
    expect(a.y + a.height / 2).toBeLessThanOrEqual(height);
    for (const b of points.slice(i + 1)) expect(apart(a, b)).toBe(true);
  }
}

describe('layoutMiniNetwork', () => {
  const sets: Array<[string, string, readonly string[], number]> = [
    ['long Chinese titles', '老挝的债务困境', LONG, 5],
    ['a fifteen-character middle page', '老挝的债务困境与中国贷款的偿还条件', LONG, 5],
    ['long English titles', 'Laos debt troubles', LONG_LATIN, 5],
    ['only directly linked pages', '老挝的债务困境', LONG, 9],
  ];
  for (const [width, height] of [
    [310, 210],
    [320, 210],
    [350, 210],
    [400, 220],
  ] as const) {
    it.each(sets)(
      `draws all ten points in a ${width}×${height} box with %s, apart and cut evenly`,
      (_, centreTitle, titles, firsts) => {
        const { centre, points } = mini(width, height, centreTitle, titles, firsts);
        expect(points).toHaveLength(9);
        expectClear(width, height, centre, points);
        for (const point of points) expect(point.width).toBeGreaterThanOrEqual(Math.min(point.full, MINI_MIN_WIDTH));
        const cut = new Set(points.filter((point) => point.width < point.full).map((point) => point.width));
        expect(cut.size).toBeLessThanOrEqual(1);
      },
    );
  }

  it('shows short titles whole and keeps the same places for the same points', () => {
    const first = mini(350, 210, '老挝的债务困境', SHORT);
    for (const point of first.points) expect(point.width).toBe(point.full);
    expect(mini(350, 210, '老挝的债务困境', SHORT)).toEqual(first);
  });

  it('leaves out pages two steps away first when even the shortest cut leaves no room', () => {
    const { centre, points } = mini(220, 150, '老挝的债务困境', LONG);
    expect(points.length).toBeGreaterThan(0);
    expect(points.length).toBeLessThan(9);
    expectClear(220, 150, centre, points);
    for (const point of points) expect(point.width).toBeGreaterThanOrEqual(MINI_MIN_WIDTH);
    const kept = new Set(points.map((point) => point.id));
    const keptSecond = [...kept].some((id) => Number(id.slice(3)) >= 5);
    const droppedFirst = [0, 1, 2, 3, 4].some((index) => !kept.has(`nb_${index}`));
    expect(keptSecond && droppedFirst).toBe(false);
  });
});

describe('placeNotes', () => {
  it('keeps every note off every point of the entrance network', () => {
    const titles = ['人民币汇率', '老挝的债务困境', '出口定价', '东南亚铁路贷款', '央行外汇储备', '跨境支付系统'];
    const nodes = titles.map((title, index) => ({
      id: `pg_${index}`,
      width: textWidth(title, 14) + 32,
      height: 38,
    }));
    const links = titles.slice(1).map((_, index) => ({ a: 'pg_0', b: `pg_${index + 1}` }));
    const layout = layoutNetwork(nodes, links);
    const points = nodes.map((node) => ({ ...layout.positions.get(node.id)!, width: node.width, height: node.height }));
    const notes = links.map((link) => ({
      id: `${link.a}-${link.b}`,
      a: layout.positions.get(link.a)!,
      b: layout.positions.get(link.b)!,
      width: noteWidth('合成：汇率影响出口定价和债务偿还', 12, 8),
      height: 22,
    }));
    const placed = placeNotes(notes, points);
    for (const note of notes) {
      const box = { ...placed.get(note.id)!, width: note.width, height: note.height };
      for (const point of points) expect(apart(box, point)).toBe(true);
    }
  });
});
