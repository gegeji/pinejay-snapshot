import { EventEmitter, Readable } from 'node:stream';
import type { ServerResponse } from 'node:http';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BoardRouteContext } from '../../shared/contracts/host-service.js';
import { closeDb, getDb } from '../../shared/db/connection.js';

const mocks = vi.hoisted(() => ({
  adapter: vi.fn(),
}));

vi.mock('../../core/permissions/db/user-roles.js', () => ({
  isOwner: vi.fn((userId: string) => userId === 'telegram:1'),
  getOwners: vi.fn(() => [{ user_id: 'telegram:1', role: 'owner', agent_group_id: null }]),
}));
vi.mock('./adapter.js', () => ({ loadLearningDomainAdapter: mocks.adapter }));

import { courseBoardRoute } from './course-board-route.js';
import { courseEvents } from './course-events.js';
import { learningHost } from './host-context.js';
import { WEB_MESSAGE_MAX_CHARS, postCourseWebMessage } from './course-web-message.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const GROUP = 'course-agent';
const CHANNEL = 'economics-course';
const route = { channelType: 'telegram', platformId: 'telegram:-100', threadId: 'telegram:-100:11' };

const injectInbound = vi.fn();
const send = vi.fn((_group: string, _session: string, message: { id: string }) => ({
  messageId: message.id,
  created: true,
}));
const notify = vi.fn();

function accepted(created = true) {
  return {
    status: 'accepted' as const,
    messageId: 'web-req-12345678:course-agent',
    sessionId: 'sess-1',
    created,
    route,
  };
}

function setup(learnerKey = 'owner') {
  const db = initMigratedTestDb();
  db.prepare('INSERT INTO agent_groups (id, name, folder, created_at) VALUES (?, ?, ?, ?)').run(
    GROUP,
    'Course agent',
    GROUP,
    '2026-07-27T00:00:00.000Z',
  );
  db.prepare('INSERT INTO logical_channels (id, name, kind, agent_group_id, created_at) VALUES (?, ?, ?, ?, ?)').run(
    CHANNEL,
    'Economics',
    'front',
    GROUP,
    '2026-07-27T00:00:00.000Z',
  );
  db.prepare(
    `INSERT INTO sessions (id, agent_group_id, logical_channel_id, thread_id, status, container_status, created_at)
     VALUES ('sess-1', ?, ?, 'telegram:-100:11', 'active', 'stopped', '2026-07-27T00:00:00.000Z')`,
  ).run(GROUP, CHANNEL);
  db.prepare(
    `INSERT INTO learning_frontiers (course_key, learner_key, adapter_id, adapter_version, created_at, updated_at)
     VALUES (?, ?, 'economics', '1', '2026-07-27T00:00:00.000Z', '2026-07-27T00:00:00.000Z')`,
  ).run(CHANNEL, learnerKey);
  mocks.adapter.mockImplementation((group: { id: string }) =>
    group.id === GROUP
      ? {
          schema_version: 1,
          id: 'economics',
          adapter_version: '1',
          label: 'Economics',
          learner_key: learnerKey,
          learner_profile: {},
          anchor_goal: 'goal',
          competence_model: [],
          concept_graph: {},
          knowledge_types: [],
          misconception_library: [],
          activity_generators: [],
          representation_rules: [],
          evidence_rules: [],
          epistemic_rules: [],
          safety_boundaries: [],
        }
      : null,
  );
  injectInbound.mockReset().mockResolvedValue(accepted());
  send.mockClear();
  notify.mockClear();
  learningHost.set({
    agent: { notify, wake: vi.fn(), settlePendingMessages: vi.fn() },
    messages: { send, editReplyMarkup: vi.fn() },
    logicalChannels: { injectInbound },
    query: { inboundTurn: vi.fn(), processingClaimIds: vi.fn() },
  } as never);
}

afterEach(() => {
  courseEvents.closeAll();
  closeDb();
});

describe('web message into the course conversation', () => {
  beforeEach(() => setup());

  it('writes the owner message with a web origin and mirrors it once, without waking or recording anything', async () => {
    const result = await postCourseWebMessage(GROUP, { text: '  why is the rate real?  ', requestId: 'req-12345678' });

    expect(result).toEqual({ status: 202, body: { messageId: 'web-req-12345678:course-agent', created: true } });
    expect(injectInbound).toHaveBeenCalledWith({
      agentGroupId: GROUP,
      logicalChannelId: CHANNEL,
      actorUserId: 'telegram:1',
      text: 'why is the rate real?',
      origin: 'web',
      requestId: 'web-req-12345678',
    });
    expect(send).toHaveBeenCalledTimes(1);
    const [group, session, mirror] = send.mock.calls[0] as unknown as [
      string,
      string,
      { id: string; kind: string; content: string; inReplyTo?: string },
    ];
    expect([group, session]).toEqual([GROUP, 'sess-1']);
    expect(mirror).toMatchObject({ kind: 'chat', ...route });
    expect(mirror.inReplyTo).toBeUndefined();
    expect(JSON.parse(mirror.content)).toEqual({
      type: 'learning_web_mirror',
      text: '在网页上问：why is the rate real?',
    });
    expect(notify).not.toHaveBeenCalled();
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM learning_evidence').get() as { n: number }).n).toBe(0);
  });

  it('does not mirror a request that was already written', async () => {
    injectInbound.mockResolvedValue(accepted(false));
    const result = await postCourseWebMessage(GROUP, { text: 'again', requestId: 'req-12345678' });
    expect(result).toMatchObject({ status: 202, body: { created: false } });
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps the learner message when the topic line cannot be queued', async () => {
    send.mockImplementationOnce(() => {
      throw new Error('outbox unavailable');
    });
    const result = await postCourseWebMessage(GROUP, { text: 'hello' });
    expect(result.status).toBe(202);
  });

  it('signals the open pages of the course', async () => {
    const writes: string[] = [];
    const res = Object.assign(new EventEmitter(), {
      writeHead: () => undefined,
      write: (chunk: string) => writes.push(chunk),
      end: () => undefined,
    }) as unknown as ServerResponse;
    courseEvents.subscribe(GROUP, res);
    await postCourseWebMessage(GROUP, { text: 'hello' });
    expect(writes.some((chunk) => chunk.startsWith('data: '))).toBe(true);
  });

  it('refuses empty, over-long and malformed requests before touching the conversation', async () => {
    expect(await postCourseWebMessage(GROUP, { text: '   ' })).toMatchObject({
      status: 400,
      body: { error: 'text_required' },
    });
    expect(await postCourseWebMessage(GROUP, {})).toMatchObject({ status: 400 });
    expect(await postCourseWebMessage(GROUP, { text: 'x'.repeat(WEB_MESSAGE_MAX_CHARS + 1) })).toMatchObject({
      status: 400,
      body: { error: 'text_too_long' },
    });
    expect(await postCourseWebMessage(GROUP, { text: 'x'.repeat(WEB_MESSAGE_MAX_CHARS) })).toMatchObject({
      status: 202,
    });
    injectInbound.mockClear();
    expect(await postCourseWebMessage(GROUP, { text: 'hi', requestId: 'short' })).toMatchObject({
      status: 400,
      body: { error: 'invalid_request_id' },
    });
    expect(injectInbound).not.toHaveBeenCalled();
  });

  it('answers 404 for another course or a group that is not a course', async () => {
    expect(await postCourseWebMessage('another-course', { text: 'hi' })).toMatchObject({ status: 404 });
    mocks.adapter.mockReturnValue(null);
    expect(await postCourseWebMessage(GROUP, { text: 'hi' })).toMatchObject({ status: 404 });
    expect(injectInbound).not.toHaveBeenCalled();
  });

  it('maps a channel the core refuses to a conflict, a missing channel to 404 and a forbidden actor to 403', async () => {
    injectInbound.mockResolvedValueOnce({ status: 'no_binding' });
    expect(await postCourseWebMessage(GROUP, { text: 'hi' })).toMatchObject({
      status: 409,
      body: { error: 'course_channel_unavailable' },
    });
    injectInbound.mockResolvedValueOnce({ status: 'no_channel' });
    expect(await postCourseWebMessage(GROUP, { text: 'hi' })).toMatchObject({ status: 404 });
    injectInbound.mockResolvedValueOnce({ status: 'forbidden' });
    expect(await postCourseWebMessage(GROUP, { text: 'hi' })).toMatchObject({ status: 403 });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('web message for a course of another learner', () => {
  it('is refused and writes nothing', async () => {
    setup('telegram:2');
    expect(await postCourseWebMessage(GROUP, { text: 'hi' })).toMatchObject({
      status: 403,
      body: { error: 'course_read_only' },
    });
    expect(injectInbound).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('course messages and events routes', () => {
  beforeEach(() => setup());

  function drive(
    method: 'GET' | 'POST',
    pathname: string,
    options: { context?: Partial<BoardRouteContext>; body?: string; url?: string } = {},
  ) {
    let status = 0;
    let headers: Record<string, string> = {};
    const chunks: string[] = [];
    const res = Object.assign(new EventEmitter(), {
      writeHead: (code: number, h?: Record<string, string>) => {
        status = code;
        headers = h ?? {};
      },
      write: (chunk: string) => chunks.push(chunk),
      end: (text?: string) => {
        if (text) chunks.push(text);
      },
    }) as unknown as ServerResponse;
    const req = Object.assign(Readable.from(options.body === undefined ? [] : [Buffer.from(options.body)]), {
      url: options.url ?? pathname,
    });
    const context: BoardRouteContext = {
      actorId: 'tester',
      recordAudit: vi.fn(),
      listener: 'local',
      loopbackToken: 'token',
      websiteSession: null,
      ...options.context,
    };
    return courseBoardRoute.handle(method, pathname, req as never, res, context).then((handled) => ({
      handled,
      status,
      headers,
      chunks,
      json: () => JSON.parse(chunks.join('')),
    }));
  }

  const base = `/api/runtime-board/courses/${GROUP}`;

  it('claims messages for POST and stream and events for GET, and exempts only the event stream from the token', () => {
    expect(courseBoardRoute.matches?.('POST', `${base}/messages`)).toBe(true);
    expect(courseBoardRoute.matches?.('GET', `${base}/messages`)).toBe(false);
    expect(courseBoardRoute.matches?.('GET', `${base}/stream`)).toBe(true);
    expect(courseBoardRoute.matches?.('POST', `${base}/stream`)).toBe(false);
    expect(courseBoardRoute.matches?.('GET', `${base}/events`)).toBe(true);
    expect(courseBoardRoute.tokenExempt?.('GET', `${base}/events`)).toBe(true);
    expect(courseBoardRoute.tokenExempt?.('GET', `${base}/stream`)).toBe(false);
    expect(courseBoardRoute.tokenExempt?.('POST', `${base}/messages`)).toBe(false);
  });

  it('refuses a message from a machine credential or an anonymous caller on the public listener', async () => {
    for (const websiteSession of [null, { username: 'bot', provider: 'token', humanSession: false }]) {
      const result = await drive('POST', `${base}/messages`, {
        body: JSON.stringify({ text: 'hi' }),
        context: { listener: 'public', websiteSession },
      });
      expect(result).toMatchObject({ status: 403 });
      expect(result.json()).toEqual({ error: 'website_login_required' });
    }
    expect(injectInbound).not.toHaveBeenCalled();
  });

  it('takes a message from a signed-in person and rejects a body that is not JSON', async () => {
    const person = { username: 'owner', provider: 'passkey', humanSession: true };
    const ok = await drive('POST', `${base}/messages`, {
      body: JSON.stringify({ text: 'hi' }),
      context: { listener: 'public', websiteSession: person },
    });
    expect(ok).toMatchObject({ status: 202 });
    const bad = await drive('POST', `${base}/messages`, { body: '{nope' });
    expect(bad).toMatchObject({ status: 400 });
    const huge = await drive('POST', `${base}/messages`, { body: JSON.stringify({ text: 'x'.repeat(200_000) }) });
    expect(huge).toMatchObject({ status: 400 });
    expect(injectInbound).toHaveBeenCalledTimes(1);
  });

  it('answers the stream for a course and 404 for another', async () => {
    const missing = await drive('GET', '/api/runtime-board/courses/missing/stream');
    expect(missing).toMatchObject({ status: 404 });
    const empty = await drive('GET', `${base}/stream`, { url: `${base}/stream?limit=5` });
    expect(empty.status).toBe(200);
    expect(empty.json()).toMatchObject({ courseKey: GROUP, items: [] });
    const bad = await drive('GET', `${base}/stream`, { url: `${base}/stream?cursor=!!` });
    expect(bad.status).toBe(400);
  });

  it('opens the event stream only for a course that exists, and cleans up on disconnect', async () => {
    const missing = await drive('GET', '/api/runtime-board/courses/missing/events');
    expect(missing.status).toBe(404);
    expect(courseEvents.subscriberCount('missing')).toBe(0);

    const open = await drive('GET', `${base}/events`);
    expect(open.status).toBe(200);
    expect(open.headers['content-type']).toBe('text/event-stream');
    expect(courseEvents.subscriberCount(GROUP)).toBe(1);

    courseBoardRoute.closeStreams?.();
    expect(courseEvents.subscriberCount(GROUP)).toBe(0);
  });
});
