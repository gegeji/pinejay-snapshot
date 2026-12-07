import { describe, expect, it } from 'vitest';

import type { TranscriptItemView } from '../../hooks/useSessionDetail';
import { bindUnboundTrace, interleaveByTime, type TraceTurnAnchor } from './turnRecords';

const item = (id: string, timestamp: string | null, kind: TranscriptItemView['kind'] = 'other'): TranscriptItemView =>
  ({ id, kind, timestamp }) as TranscriptItemView;
const turn = (id: string, timestamp: string, mergedInto: string | null = null): TraceTurnAnchor => ({
  id,
  timestamp,
  mergedInto,
});
const ids = (items: readonly TranscriptItemView[] | undefined) => (items ?? []).map((entry) => entry.id);

const TURNS = [
  turn('t1', '2026-10-07T13:27:26.000Z'),
  turn('t2', '2026-10-08T04:00:00.000Z'),
  turn('t3', '2026-10-09T12:52:20.883Z'),
];

describe('bindUnboundTrace', () => {
  it('places a record in the closest earlier loaded turn, once', () => {
    const records = [
      item('a', '2026-10-08T05:51:31.428Z', 'tool_call'),
      item('b', '2026-10-08T12:19:55.447Z'),
      item('c', '2026-10-09T12:52:20.883Z'),
    ];
    const split = bindUnboundTrace(TURNS, records, true);
    expect(ids(split.byTurn.get('t2'))).toEqual(['a', 'b']);
    expect(ids(split.byTurn.get('t3'))).toEqual(['c']);
    expect(split.remaining).toEqual([]);
  });

  it('keeps records without a usable time at the bottom', () => {
    const split = bindUnboundTrace(TURNS, [item('x', null), item('y', 'not a time')], true);
    expect(ids(split.remaining)).toEqual(['x', 'y']);
    expect(split.byTurn.size).toBe(0);
  });

  it('holds a record older than every loaded turn while earlier turns are unloaded', () => {
    const early = item('e', '2026-10-01T00:00:00.000Z');
    expect(bindUnboundTrace(TURNS, [early], true)).toEqual({ byTurn: new Map(), remaining: [] });
    const withOlder = [turn('t0', '2026-09-30T00:00:00.000Z'), ...TURNS];
    expect(ids(bindUnboundTrace(withOlder, [early], true).byTurn.get('t0'))).toEqual(['e']);
  });

  it('lists a record before the whole session first turn at the bottom', () => {
    const early = item('e', '2026-10-01T00:00:00.000Z');
    expect(ids(bindUnboundTrace(TURNS, [early], false).remaining)).toEqual(['e']);
  });

  it('gives the records of a turn merged into a batch to the batch owner when it is loaded', () => {
    const turns = [turn('m1', '2026-10-08T04:00:00.000Z', 'm2'), turn('m2', '2026-10-08T04:01:00.000Z')];
    const split = bindUnboundTrace(turns, [item('a', '2026-10-08T04:00:30.000Z')], false);
    expect(ids(split.byTurn.get('m2'))).toEqual(['a']);
    const alone = bindUnboundTrace([turns[0]], [item('a', '2026-10-08T04:00:30.000Z')], false);
    expect(ids(alone.byTurn.get('m1'))).toEqual(['a']);
  });

  it('does not duplicate a record across repeated pages', () => {
    const records = [item('a', '2026-10-08T05:51:31.428Z')];
    const first = bindUnboundTrace(TURNS.slice(1), records, true);
    const second = bindUnboundTrace(TURNS, records, true);
    const count = (split: ReturnType<typeof bindUnboundTrace>) =>
      [...split.byTurn.values()].flat().length + split.remaining.length;
    expect(count(first)).toBe(1);
    expect(count(second)).toBe(1);
  });
});

describe('bindUnboundTrace with Host-bound records', () => {
  it('places a record that starts exactly with a turn in that turn', () => {
    const split = bindUnboundTrace(TURNS, [item('eq', '2026-10-08T04:00:00.000Z')], true);
    expect(ids(split.byTurn.get('t2'))).toEqual(['eq']);
  });

  it('never places a record the owner turn already holds', () => {
    const own = item('own', '2026-10-08T05:00:00.000Z');
    const split = bindUnboundTrace(TURNS, [own], true, [own]);
    expect(split.byTurn.size).toBe(0);
    expect(split.remaining).toEqual([]);
  });

  it('keeps the Host binding when the record time falls into the next turn', () => {
    const next = [turn('t4', '2026-10-08T12:19:40.000Z'), turn('t3', '2026-10-08T12:00:00.000Z')];
    const bound = item('settings', '2026-10-08T12:19:41.706Z');
    const split = bindUnboundTrace(next, [bound], false, [bound]);
    expect(split.byTurn.size).toBe(0);
  });

  it('places each record once while pages load', () => {
    const records = [item('a', '2026-10-08T05:51:31.428Z'), item('b', '2026-10-07T01:00:00.000Z')];
    const page1 = bindUnboundTrace(TURNS.slice(1), records, true);
    expect(ids(page1.byTurn.get('t2'))).toEqual(['a']);
    expect(page1.remaining).toEqual([]);
    const older = [turn('t0', '2026-10-06T00:00:00.000Z'), ...TURNS];
    const page2 = bindUnboundTrace(older, records, true, [records[0]]);
    expect(ids(page2.byTurn.get('t0'))).toEqual(['b']);
    expect(page2.byTurn.get('t2')).toBeUndefined();
    expect(page2.remaining).toEqual([]);
  });
});

describe('interleaveByTime', () => {
  it('orders placed records among the turn own records without reordering those', () => {
    const own = [item('o1', '2026-10-08T04:00:01.000Z'), item('o2', '2026-10-08T04:10:00.000Z'), item('o3', null)];
    const placed = [item('p2', '2026-10-08T04:20:00.000Z'), item('p1', '2026-10-08T04:05:00.000Z')];
    expect(ids(interleaveByTime(own, placed))).toEqual(['o1', 'p1', 'o2', 'o3', 'p2']);
  });
});
