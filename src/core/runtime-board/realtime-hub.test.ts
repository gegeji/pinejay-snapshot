import { afterEach, describe, expect, it, vi } from 'vitest';

import { invalidateSnapshotCache } from './snapshot-cache.js';
import { RealtimeHub, markSnapshotDirty, realtimeHub, type RtEvent } from './realtime-hub.js';

describe('RealtimeHub', () => {
  it('publish is a zero-cost no-op with no subscribers (no seq bump)', () => {
    const hub = new RealtimeHub();
    expect(() => hub.publish({ topic: 'board', type: 'snapshot-dirty' })).not.toThrow();

    const seen: RtEvent[] = [];
    hub.subscribe('board', (e) => seen.push(e));
    hub.publish({ topic: 'board', type: 'snapshot-dirty' });

    expect(seen).toHaveLength(1);
    expect(seen[0].seq).toBe(1);
  });

  it('assigns a per-topic monotonic seq, independent across topics', () => {
    const hub = new RealtimeHub();
    const board: RtEvent[] = [];
    const session: RtEvent[] = [];
    hub.subscribe('board', (e) => board.push(e));
    hub.subscribe('session:abc', (e) => session.push(e));

    hub.publish({ topic: 'board', type: 'snapshot-dirty' });
    hub.publish({ topic: 'session:abc', type: 'turn-state' });
    hub.publish({ topic: 'board', type: 'snapshot-dirty' });

    expect(board.map((e) => e.seq)).toEqual([1, 2]);
    expect(session.map((e) => e.seq)).toEqual([1]);
    expect(board[0].topic).toBe('board');
    expect(session[0].topic).toBe('session:abc');
  });

  it('stamps ts by default and honors a producer ts override', () => {
    const hub = new RealtimeHub();
    const seen: RtEvent[] = [];
    hub.subscribe('board', (e) => seen.push(e));

    hub.publish({ topic: 'board', type: 'snapshot-dirty' });
    hub.publish({ topic: 'board', type: 'reply-delta', ts: '2020-01-01T00:00:00.000Z' });

    expect(seen[0].ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(seen[1].ts).toBe('2020-01-01T00:00:00.000Z');
  });

  it('defaults payload to null when omitted', () => {
    const hub = new RealtimeHub();
    const seen: RtEvent[] = [];
    hub.subscribe('board', (e) => seen.push(e));
    hub.publish({ topic: 'board', type: 'snapshot-dirty' });
    expect(seen[0].payload).toBeNull();
  });

  it('isolates a throwing listener: publish never throws and other listeners still receive', () => {
    const hub = new RealtimeHub();
    const good: RtEvent[] = [];
    hub.subscribe('board', () => {
      throw new Error('boom');
    });
    hub.subscribe('board', (e) => good.push(e));

    expect(() => hub.publish({ topic: 'board', type: 'snapshot-dirty' })).not.toThrow();
    expect(good).toHaveLength(1);
    expect(good[0].seq).toBe(1);
  });

  it('unsubscribe stops delivery and is idempotent', () => {
    const hub = new RealtimeHub();
    const seen: RtEvent[] = [];
    const unsub = hub.subscribe('board', (e) => seen.push(e));

    hub.publish({ topic: 'board', type: 'snapshot-dirty' });
    expect(seen).toHaveLength(1);
    expect(hub.subscriberCount('board')).toBe(1);

    unsub();
    expect(hub.hasSubscribers('board')).toBe(false);
    unsub();

    hub.publish({ topic: 'board', type: 'snapshot-dirty' });
    expect(seen).toHaveLength(1);
  });

  it('keeps seq monotonic across a reconnect on the same topic', () => {
    const hub = new RealtimeHub();
    const first: RtEvent[] = [];
    const unsub = hub.subscribe('board', (e) => first.push(e));
    hub.publish({ topic: 'board', type: 'snapshot-dirty' });
    unsub();

    const second: RtEvent[] = [];
    hub.subscribe('board', (e) => second.push(e));
    hub.publish({ topic: 'board', type: 'snapshot-dirty' });

    expect(first[0].seq).toBe(1);
    expect(second[0].seq).toBe(2);
  });

  it('markSnapshotDirty publishes a null-payload snapshot-dirty on the board topic', () => {
    const hub = new RealtimeHub();
    const seen: RtEvent[] = [];
    hub.subscribe('board', (e) => seen.push(e));

    markSnapshotDirty(hub);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ topic: 'board', type: 'snapshot-dirty', payload: null });
  });
});

class FakeRes {
  frames: string[] = [];
  throwOnWrite = false;
  endCalls = 0;
  write(chunk: string): boolean {
    if (this.throwOnWrite) throw new Error('EPIPE');
    this.frames.push(chunk);
    return true;
  }
  end(): this {
    this.endCalls += 1;
    return this;
  }
}

describe('RealtimeHub.subscribeSse', () => {
  it('serializes each event as a single SSE data frame carrying the full RtEvent', () => {
    const hub = new RealtimeHub();
    const res = new FakeRes();
    hub.subscribeSse('board', res as unknown as import('http').ServerResponse);

    hub.publish({ topic: 'board', type: 'snapshot-dirty' });

    expect(res.frames).toHaveLength(1);
    expect(res.frames[0]).toMatch(/^data: /);
    expect(res.frames[0].endsWith('\n\n')).toBe(true);
    const parsed = JSON.parse(res.frames[0].slice('data: '.length).trimEnd()) as RtEvent;
    expect(parsed).toMatchObject({ topic: 'board', type: 'snapshot-dirty', seq: 1, payload: null });
    expect(typeof parsed.ts).toBe('string');
  });

  it('drops the connection on a write failure and stops delivering to it', () => {
    const hub = new RealtimeHub();
    const res = new FakeRes();
    hub.subscribeSse('board', res as unknown as import('http').ServerResponse);
    expect(hub.subscriberCount('board')).toBe(1);

    res.throwOnWrite = true;
    expect(() => hub.publish({ topic: 'board', type: 'snapshot-dirty' })).not.toThrow();
    expect(hub.subscriberCount('board')).toBe(0);

    res.throwOnWrite = false;
    hub.publish({ topic: 'board', type: 'snapshot-dirty' });
    expect(res.frames).toHaveLength(0);
  });

  it('returns an unsubscribe that stops further frames', () => {
    const hub = new RealtimeHub();
    const res = new FakeRes();
    const unsub = hub.subscribeSse('board', res as unknown as import('http').ServerResponse);

    hub.publish({ topic: 'board', type: 'snapshot-dirty' });
    expect(res.frames).toHaveLength(1);

    unsub();
    hub.publish({ topic: 'board', type: 'snapshot-dirty' });
    expect(res.frames).toHaveLength(1);
  });

  it('ends every active SSE response, removes its subscription, and is idempotent', () => {
    const hub = new RealtimeHub();
    const board = new FakeRes();
    const session = new FakeRes();
    hub.subscribeSse('board', board as unknown as import('http').ServerResponse);
    hub.subscribeSse('session:s1', session as unknown as import('http').ServerResponse);

    hub.closeAllSse();
    hub.closeAllSse();

    expect(board.endCalls).toBe(1);
    expect(session.endCalls).toBe(1);
    expect(hub.subscriberCount('board')).toBe(0);
    expect(hub.subscriberCount('session:s1')).toBe(0);
  });
});

describe('snapshot-dirty wiring', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
    vi.restoreAllMocks();
  });

  it('invalidateSnapshotCache emits a snapshot-dirty ping on the singleton hub', () => {
    const seen: RtEvent[] = [];
    cleanups.push(realtimeHub.subscribe('board', (e) => seen.push(e)));

    invalidateSnapshotCache();

    expect(seen.some((e) => e.type === 'snapshot-dirty')).toBe(true);
  });
});
