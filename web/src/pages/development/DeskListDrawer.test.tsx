import { describe, expect, it } from 'vitest';
import type { OfficeDesk } from '../../../../src/extensions/development/desks';
import { deskListOrder, mergeTargets, swapOrders } from './DeskListDrawer';

const desk = (id: string, order: number, extra: Partial<OfficeDesk> = {}): OfficeDesk => ({
  id,
  name: id,
  machine: 'host-a',
  agent: null,
  order,
  lastSeenAt: null,
  createdAt: `2026-11-28T00:00:0${order}.000Z`,
  state: 'present',
  members: [{ id, machine: 'host-a', agent: null }],
  work: [],
  ...extra,
});

describe('desk list', () => {
  it('lists shown desks by order and hidden desks after them', () => {
    const rows = deskListOrder([desk('c', 3), desk('h', 1, { hidden: true }), desk('a', 2)]);
    expect(rows.map((row) => row.id)).toEqual(['a', 'c', 'h']);
  });

  it('swaps two orders, and pulls equal orders one step apart instead', () => {
    expect(swapOrders(desk('a', 2), desk('b', 5), true)).toEqual([
      ['a', 5],
      ['b', 2],
    ]);
    expect(swapOrders(desk('a', 3), desk('b', 3), true)).toEqual([['a', 2]]);
    expect(swapOrders(desk('a', 1), desk('b', 1), true)).toEqual([['a', 1]]);
    expect(swapOrders(desk('a', 3), desk('b', 3), false)).toEqual([['a', 4]]);
  });

  it('offers every other desk as a merge target', () => {
    const desks = [desk('a', 1), desk('b', 2), desk('c', 3)];
    expect(mergeTargets(desks, desks[1]).map((entry) => entry.id)).toEqual(['a', 'c']);
  });
});
