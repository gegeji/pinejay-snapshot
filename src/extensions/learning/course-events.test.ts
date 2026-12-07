import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DeliveryPolicyMessage, DeliveryPolicySession } from '../../shared/contracts/delivery-policy.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { COURSE_EVENTS_HEARTBEAT_MS, CourseEventHub, courseEvents } from './course-events.js';
import { decodeCourseCursor } from './course-stream-cursor.js';
import { createLearningDeliveryPolicy } from './delivery-policy.js';

vi.mock('../../shared/db/agent-groups.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/db/agent-groups.js')>();
  return { ...actual, getAgentGroup: vi.fn() };
});

interface FakeStream extends EventEmitter {
  status: number;
  headers: Record<string, string>;
  writes: string[];
  ended: boolean;
  failWrites: boolean;
}

function fakeStream(): FakeStream & ServerResponse {
  const res = new EventEmitter() as FakeStream;
  res.status = 0;
  res.headers = {};
  res.writes = [];
  res.ended = false;
  res.failWrites = false;
  Object.assign(res, {
    writeHead(code: number, headers: Record<string, string>) {
      res.status = code;
      res.headers = headers;
    },
    write(chunk: string) {
      if (res.failWrites) throw new Error('socket closed');
      res.writes.push(chunk);
      return true;
    },
    end() {
      res.ended = true;
    },
  });
  return res as FakeStream & ServerResponse;
}

const changes = (res: FakeStream) =>
  res.writes.filter((chunk) => chunk.startsWith('data: ')).map((chunk) => JSON.parse(chunk.slice(6)));

describe('course event hub', () => {
  it('opens an event stream and signals a change with a cursor that only grows', () => {
    let now = 1_000_000;
    const hub = new CourseEventHub({ now: () => now, setInterval: () => setTimeout(() => undefined, 0) as never });
    const res = fakeStream();

    hub.subscribe('course', res);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/event-stream');
    expect(res.writes[0]).toContain(': connected');

    hub.publish('course');
    hub.publish('course');
    now += 5;
    hub.publish('course');
    const events = changes(res);
    expect(events).toHaveLength(3);
    expect(events.every((event) => event.type === 'changed')).toBe(true);
    const cursors = events.map((event) => decodeCourseCursor(event.cursor)!);
    for (let i = 1; i < cursors.length; i += 1) expect(cursors[i].at >= cursors[i - 1].at).toBe(true);
    expect(new Set(events.map((event) => event.cursor)).size).toBe(3);
  });

  it('signals only the course that changed', () => {
    const hub = new CourseEventHub();
    const one = fakeStream();
    const two = fakeStream();
    hub.subscribe('one', one);
    hub.subscribe('two', two);

    hub.publish('one');

    expect(changes(one)).toHaveLength(1);
    expect(changes(two)).toHaveLength(0);
    hub.closeAll();
  });

  it('sends a heartbeat comment while idle', () => {
    vi.useFakeTimers();
    try {
      const hub = new CourseEventHub();
      const res = fakeStream();
      hub.subscribe('course', res);
      vi.advanceTimersByTime(COURSE_EVENTS_HEARTBEAT_MS * 2);
      expect(res.writes.filter((chunk) => chunk.startsWith(': keep-alive'))).toHaveLength(2);
      res.emit('close');
      vi.advanceTimersByTime(COURSE_EVENTS_HEARTBEAT_MS * 2);
      expect(res.writes.filter((chunk) => chunk.startsWith(': keep-alive'))).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cleans up on disconnect and on a failed write, and ends every stream on close', () => {
    const hub = new CourseEventHub();
    const gone = fakeStream();
    const broken = fakeStream();
    const open = fakeStream();
    hub.subscribe('course', gone);
    hub.subscribe('course', broken);
    hub.subscribe('course', open);
    expect(hub.subscriberCount('course')).toBe(3);

    gone.emit('close');
    expect(hub.subscriberCount('course')).toBe(2);
    broken.failWrites = true;
    hub.publish('course');
    expect(hub.subscriberCount('course')).toBe(1);
    expect(changes(open)).toHaveLength(1);

    hub.closeAll();
    expect(open.ended).toBe(true);
    expect(hub.subscriberCount('course')).toBe(0);
  });
});

describe('course events from delivery', () => {
  const session: DeliveryPolicySession = {
    id: 'session-1',
    agent_group_id: 'course-group',
    messaging_group_id: 'mg',
    thread_id: null,
    logical_channel_id: null,
    status: 'active',
    container_status: 'idle',
    last_active: null,
    created_at: '2026-08-07T00:00:00.000Z',
  };
  const message: DeliveryPolicyMessage = {
    id: 'out-1',
    kind: 'chat',
    platform_id: 'telegram:1',
    channel_type: 'telegram',
    thread_id: null,
    in_reply_to: null,
    content: { text: 'a lecture' },
  };
  const policy = createLearningDeliveryPolicy({ recordRuntimeEvent: vi.fn() });

  afterEach(() => courseEvents.closeAll());

  async function complete(outcome: 'accepted' | 'retrying', receipts: string[]) {
    vi.mocked(getAgentGroup).mockReturnValue(undefined);
    const parsed = await policy.afterContentParsed({ message, session, state: undefined });
    if (parsed.decision !== 'continue') throw new Error('unexpected skip');
    await policy.completeAttempt({
      message,
      session,
      state: parsed.state,
      attempt: {
        outcome,
        firstPlatformMessageId: 'telegram:1:9',
        finalPlatformMessageId: 'telegram:1:9',
        error: outcome === 'retrying' ? new Error('network') : undefined,
        errorSummary: outcome === 'retrying' ? 'network' : undefined,
        markDeliveredOnce: async () => {
          receipts.push('receipt');
        },
        sendFollowUp: async () => null,
      } as never,
    });
  }

  it('signals the course once the delivery receipt is written, not on a retry', async () => {
    const res = fakeStream();
    courseEvents.subscribe('course-group', res);
    const order: string[] = [];
    const write = res.write.bind(res);
    res.write = ((chunk: string) => {
      if (chunk.startsWith('data: ')) order.push('signal');
      return write(chunk);
    }) as never;

    await complete('retrying', order);
    expect(changes(res)).toHaveLength(0);

    await complete('accepted', order);
    expect(changes(res)).toHaveLength(1);
    expect(order).toEqual(['receipt', 'signal']);
  });
});
