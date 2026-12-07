import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { OfficeDesk, WorkEvent } from '../../../../src/extensions/development/desks';
import type { WorkItemListEntry } from '../../../../src/extensions/development/types';
import { actFor, isQuietHour, officeCounts } from './OfficeView';
import {
  balanceRows,
  bubbleLines,
  DESK_TAG_MAX,
  fitTag,
  layoutOffice,
  OfficeScene,
  type OfficeAct,
} from './OfficeScene';

const entry = (stage: WorkItemListEntry['stage'], extra: Partial<WorkItemListEntry> = {}): WorkItemListEntry => ({
  id: `DEV-${Math.random().toString(16).slice(2, 10)}`,
  title: '示例',
  kind: 'feature',
  status: 'ready',
  module: '示例',
  impact: '示例',
  priority: 0,
  createdAt: '2026-11-20T00:00:00.000Z',
  updatedAt: '2026-11-28T10:00:00.000Z',
  stage,
  ...extra,
});

const desk = (id: string, members: string[] = [id], machine = 'host-a'): OfficeDesk => ({
  id,
  name: id,
  machine,
  agent: 'codex',
  order: 1,
  lastSeenAt: null,
  createdAt: '2026-11-20T00:00:00.000Z',
  state: 'present',
  members: members.map((member) => ({ id: member, machine, agent: 'codex' })),
  work: [],
});

const event = (fields: Partial<WorkEvent>): WorkEvent => ({
  seq: 1,
  at: '2026-11-28T10:00:00.000Z',
  kind: 'status',
  itemId: 'DEV-1',
  ...fields,
});

describe('office counts', () => {
  it('counts each open stage as the list does, red pins among the live items, and only today’s closures', () => {
    const now = new Date('2026-11-28T12:00:00');
    const counts = officeCounts(
      [
        entry('triage'),
        entry('triage'),
        entry('todo'),
        entry('follow-up', { flags: ['merged-unverified'] }),
        entry('follow-up'),
        entry('done', { updatedAt: new Date('2026-11-28T09:00:00').toISOString() }),
        entry('done', { updatedAt: new Date('2026-11-27T09:00:00').toISOString() }),
        entry('withdrawn'),
      ],
      now,
    );
    expect(counts).toMatchObject({ triage: 2, todo: 1, followUp: 2, mergedUnverified: 1, doneToday: 1 });
  });

  it('treats 23:00 to 08:00 as quiet hours', () => {
    expect(isQuietHour(new Date('2026-11-28T23:00:00'))).toBe(true);
    expect(isQuietHour(new Date('2026-11-28T07:59:00'))).toBe(true);
    expect(isQuietHour(new Date('2026-11-28T08:00:00'))).toBe(false);
  });
});

describe('office acts', () => {
  const desks = [desk('desk-a'), desk('desk-b', ['desk-b', 'desk-c'])];
  it('plays a registration, a start at the desk the event names, and a merge', () => {
    expect(actFor(event({ from: null, to: 'proposed' }), desks, 1, new Map())).toEqual({ kind: 'arrive', key: 1 });
    expect(actFor(event({ kind: 'started', role: 'implementation', desk: 'desk-c' }), desks, 2, new Map())).toEqual({
      kind: 'start',
      key: 2,
      slot: 1,
    });
    expect(actFor(event({ kind: 'integrated' }), desks, 3, new Map())).toEqual({ kind: 'merge', key: 3 });
  });

  it('marks a sent-back item at the desk that last worked on it, else at the review desk', () => {
    const last = new Map([['DEV-1', 'desk-a']]);
    expect(actFor(event({ kind: 'sent-back' }), desks, 4, last)).toEqual({ kind: 'sent-back', key: 4, slot: 0 });
    expect(actFor(event({ kind: 'sent-back', itemId: 'DEV-2' }), desks, 5, last)).toEqual({
      kind: 'sent-back',
      key: 5,
      slot: null,
    });
  });

  it('seats a verification at the desk of the machine it runs on', () => {
    const machines = [desk('desk-a'), desk('desk-m', ['desk-m'], 'mac')];
    expect(actFor(event({ kind: 'started', role: 'verification', machine: 'mac' }), machines, 8, new Map())).toEqual({
      kind: 'start',
      key: 8,
      slot: 1,
    });
  });

  it('plays nothing for later status changes or a start with no known desk', () => {
    expect(actFor(event({ from: 'proposed', to: 'ready' }), desks, 6, new Map())).toBeNull();
    expect(actFor(event({ kind: 'started', role: 'verification' }), desks, 7, new Map())).toBeNull();
    expect(actFor(event({ kind: 'desk-added', desk: 'desk-a' }), desks, 9, new Map())).toBeNull();
  });
});

describe('desk name tags', () => {
  it('keeps a short name whole and cuts a long host name to fit inside one desk slot', () => {
    expect(fitTag('Host A', '实现中', DESK_TAG_MAX)).toMatchObject({ shown: 'Host A' });
    const long = fitTag('example-host-7f3a-longname', '空闲', DESK_TAG_MAX);
    expect(long.shown.endsWith('…')).toBe(true);
    expect(long.width).toBeLessThanOrEqual(DESK_TAG_MAX);
    expect(fitTag('example-host-7f3a-longname', '空闲').shown).toBe('example-host-7f3a-longname');
  });
});

describe('office rows', () => {
  const kinds = (layout: ReturnType<typeof layoutOffice>) =>
    layout.rows.map((row) => row.blocks.map((block) => block.kind));
  const seats = (lines: number[]) => lines.map((count, index) => ({ lines: count, host: index === 0 }));

  it('keeps the three machine desks on one full-size row on a wide page, Host A with the stamp corner', () => {
    const layout = layoutOffice(1790, seats([2, 1, 0]));
    expect(layout.rows).toHaveLength(1);
    expect(layout.scale).toBe(1);
    expect(kinds(layout)[0]).toEqual(['door', 'shelf', 'host', 'desk', 'desk', 'review', 'wall']);
  });

  it('wraps into rows at full size instead of shrinking the scene', () => {
    const layout = layoutOffice(1310, seats([1, 0, 0, 0, 0]));
    expect(layout.scale).toBe(1);
    expect(layout.rows.length).toBeGreaterThan(1);
    expect(kinds(layout).flat()).toEqual(['door', 'shelf', 'host', ...Array(4).fill('desk'), 'review', 'wall']);
  });

  it('gives each desk its own phone row and never shrinks below reading size', () => {
    const layout = layoutOffice(356, seats([3, 1, 0]));
    expect(layout.scale).toBe(1);
    for (const row of kinds(layout))
      expect(row.filter((kind) => kind === 'desk' || kind === 'host').length).toBeLessThanOrEqual(1);
    expect(layoutOffice(330, seats([0, 0, 0])).scale).toBeGreaterThanOrEqual(0.9);
  });

  it('raises a row for a taller job list and fills earlier rows first', () => {
    const one = layoutOffice(1790, seats([1, 0, 0]));
    const four = layoutOffice(1790, seats([4, 0, 0]));
    expect(four.rows[0].top).toBeLessThan(one.rows[0].top);
    expect(bubbleLines(5)).toBe(4);
    expect(bubbleLines(2)).toBe(2);
    expect(balanceRows([100, 100, 100, 100, 100], 2)).toEqual([3, 2]);
  });
});

describe('office acts in the scene', () => {
  const labels = {
    triage: '待分诊',
    todo: '待做',
    review: '待验收',
    mergeable: '可合入',
    followUp: '已上线待核对',
    state: () => '空闲',
    rows: () => ({ rows: [], more: null }),
  };
  const counts = { triage: 3, todo: 2, review: 2, mergeable: 1, followUp: 4, mergedUnverified: 1 };

  it('plays every act without React key warnings', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const acts: OfficeAct[] = [
      { kind: 'arrive', key: 1 },
      { kind: 'start', key: 2, slot: 0 },
      { kind: 'sent-back', key: 3, slot: 0 },
      { kind: 'merge', key: 4 },
      { kind: 'return', key: 6, slot: 1 },
    ];
    for (const act of acts) {
      const { container, unmount } = render(
        <OfficeScene
          layout={layoutOffice(1790, [
            { lines: 0, host: true },
            { lines: 0, host: false },
          ])}
          title="office"
          desks={[desk('desk-a'), desk('desk-b')]}
          counts={counts}
          labels={labels}
          quiet={false}
          act={act}
        />,
      );
      expect(container.querySelectorAll('[data-office-postman]')).toHaveLength(1);
      if (act.kind === 'merge')
        expect(container.querySelector('[data-office-host] [data-office-merge]')).not.toBeNull();
      unmount();
    }
    const keyWarnings = errors.mock.calls.filter((call) => /same key|unique "key"/i.test(String(call[0])));
    errors.mockRestore();
    expect(keyWarnings).toEqual([]);
  });
});
