import fs from 'fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { closeDb, createAgentGroup, createMessagingGroup } from '../shared/db/index.js';
import { createUser } from './permissions/db/users.js';
import { grantRole } from './permissions/db/user-roles.js';
import { initMigratedTestDb } from '../shared/db/__tests__/migrated-test-db.js';

const mocks = vi.hoisted(() => ({
  requestWake: vi.fn<(...args: unknown[]) => Promise<boolean>>().mockResolvedValue(true),
}));

vi.mock('../shared/channels/channel-registry.js', () => ({
  getChannelAdapter: vi.fn().mockReturnValue({
    name: 'telegram',
    channelType: 'telegram',
    supportsThreads: true,
    setup: vi.fn(),
    teardown: vi.fn(),
    isConnected: vi.fn().mockReturnValue(true),
    deliver: vi.fn(),
  }),
}));

vi.mock('./container/request-wake.js', () => ({ requestWake: mocks.requestWake }));

vi.mock('./container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../shared/config.js', async () => {
  const actual = await vi.importActual('../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-logical-inject' };
});

const TEST_DIR = '/tmp/nanoclaw-test-logical-inject';
const PRIMARY_PLATFORM = 'telegram:-1000000000001';
const PRIMARY_THREAD = 'telegram:-1000000000001:9';
const OTHER_PLATFORM = 'telegram:-1000000000002';
const OTHER_THREAD = 'telegram:-1000000000002:4';
const OWNER = 'telegram:1';

function now(): string {
  return new Date().toISOString();
}

async function seed(): Promise<void> {
  const { createLogicalChannel, createLogicalChannelBinding } = await import('../shared/db/logical-channels.js');
  createMessagingGroup({
    id: 'mg-primary',
    channel_type: 'telegram',
    platform_id: PRIMARY_PLATFORM,
    name: 'Primary',
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  createMessagingGroup({
    id: 'mg-other',
    channel_type: 'telegram',
    platform_id: OTHER_PLATFORM,
    name: 'Other',
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  createAgentGroup({
    id: 'course_agent',
    name: 'Course',
    folder: 'course_agent',
    created_at: now(),
  });
  createLogicalChannel({
    id: 'course',
    name: 'Course',
    kind: 'front',
    agent_group_id: 'course_agent',
    created_at: now(),
  });
  createLogicalChannelBinding({
    id: 'lcb-primary',
    logical_channel_id: 'course',
    channel_type: 'telegram',
    platform_id: PRIMARY_PLATFORM,
    thread_id: PRIMARY_THREAD,
    role: 'primary',
    created_at: now(),
  });
  createLogicalChannelBinding({
    id: 'lcb-other',
    logical_channel_id: 'course',
    channel_type: 'telegram',
    platform_id: OTHER_PLATFORM,
    thread_id: OTHER_THREAD,
    role: 'mirror' as never,
    created_at: now(),
  });
  createUser({ id: OWNER, kind: 'telegram', display_name: 'Owner', created_at: now() });
  grantRole({ user_id: OWNER, role: 'owner', agent_group_id: null, granted_by: null, granted_at: now() });
}

async function routeFrom(platformId: string, threadId: string, id: string, text: string): Promise<void> {
  const { routeInbound } = await import('./router.js');
  await routeInbound({
    channelType: 'telegram',
    platformId,
    threadId,
    message: {
      id,
      kind: 'chat-sdk',
      content: JSON.stringify({ sender: 'Owner', senderId: OWNER, text }),
      timestamp: now(),
    },
  });
}

async function sessionTarget(): Promise<{ id: string; messaging_group_id: string | null; thread_id: string | null }> {
  const { findSessionForLogicalChannel } = await import('../shared/db/sessions.js');
  const session = findSessionForLogicalChannel('course_agent', 'course');
  if (!session) throw new Error('no session');
  return { id: session.id, messaging_group_id: session.messaging_group_id, thread_id: session.thread_id };
}

async function inboundRows(sessionId: string) {
  const { openInboundDb } = await import('./session/session-manager.js');
  const db = openInboundDb('course_agent', sessionId);
  try {
    return db
      .prepare('SELECT id, kind, platform_id, channel_type, thread_id, content FROM messages_in ORDER BY seq')
      .all() as Array<{
      id: string;
      kind: string;
      platform_id: string | null;
      channel_type: string | null;
      thread_id: string | null;
      content: string;
    }>;
  } finally {
    db.close();
  }
}

const input = (requestId: string, text = 'why is the rate real?') => ({
  agentGroupId: 'course_agent',
  logicalChannelId: 'course',
  actorUserId: OWNER,
  text,
  origin: 'web',
  requestId,
});

describe('writing into a logical channel without moving its reply target', () => {
  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    initMigratedTestDb();
    mocks.requestWake.mockClear();
    await seed();
  });

  afterEach(() => {
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('every channel inbound still moves the reply target to its own source', async () => {
    await routeFrom(PRIMARY_PLATFORM, PRIMARY_THREAD, 'p1', 'from the topic');
    const first = await sessionTarget();
    expect(first).toMatchObject({ messaging_group_id: 'mg-primary', thread_id: PRIMARY_THREAD });

    await routeFrom(OTHER_PLATFORM, OTHER_THREAD, 'o1', 'from the other binding');
    expect(await sessionTarget()).toMatchObject({
      id: first.id,
      messaging_group_id: 'mg-other',
      thread_id: OTHER_THREAD,
    });

    await routeFrom(PRIMARY_PLATFORM, PRIMARY_THREAD, 'p2', 'back in the topic');
    expect(await sessionTarget()).toMatchObject({ messaging_group_id: 'mg-primary', thread_id: PRIMARY_THREAD });
  });

  it('keeps the reply target where the last channel inbound put it, and names the primary binding on the row', async () => {
    const { injectLogicalChannelInbound } = await import('./inbound/logical-channel-inject.js');
    await routeFrom(OTHER_PLATFORM, OTHER_THREAD, 'o1', 'from the other binding');
    const before = await sessionTarget();

    const result = await injectLogicalChannelInbound(input('web-req-0001'));

    expect(result).toMatchObject({ status: 'accepted', created: true, sessionId: before.id });
    expect(await sessionTarget()).toEqual(before);
    const web = (await inboundRows(before.id)).find((row) => row.id === 'web-req-0001:course_agent');
    expect(web).toMatchObject({ platform_id: PRIMARY_PLATFORM, channel_type: 'telegram', thread_id: PRIMARY_THREAD });
    expect(JSON.parse(web!.content)).toMatchObject({
      schema: 'nanoclaw.inbound.v1',
      origin: 'web',
      text: 'why is the rate real?',
      sender: { user_id: OWNER },
    });
  });

  it('creates the session against the primary binding when there is none yet, and wakes it as an inbound', async () => {
    const { injectLogicalChannelInbound } = await import('./inbound/logical-channel-inject.js');

    const result = await injectLogicalChannelInbound(input('web-req-0002'));

    expect(result.status).toBe('accepted');
    expect(await sessionTarget()).toMatchObject({ messaging_group_id: 'mg-primary', thread_id: PRIMARY_THREAD });
    expect(mocks.requestWake).toHaveBeenCalledTimes(1);
    expect(mocks.requestWake.mock.calls[0]![1]).toBe('inbound');
  });

  it('writes a repeated request id once and wakes once', async () => {
    const { injectLogicalChannelInbound } = await import('./inbound/logical-channel-inject.js');
    await injectLogicalChannelInbound(input('web-req-0003'));
    const again = await injectLogicalChannelInbound(input('web-req-0003'));

    expect(again).toMatchObject({ status: 'accepted', created: false });
    const session = await sessionTarget();
    expect((await inboundRows(session.id)).filter((row) => row.id.startsWith('web-req-0003'))).toHaveLength(1);
    expect(mocks.requestWake).toHaveBeenCalledTimes(1);
  });

  it('refuses a user who cannot reach the agent group, another group, and a channel with no binding', async () => {
    const { injectLogicalChannelInbound } = await import('./inbound/logical-channel-inject.js');
    createUser({ id: 'telegram:2', kind: 'telegram', display_name: 'Stranger', created_at: now() });

    expect(await injectLogicalChannelInbound({ ...input('web-req-0004'), actorUserId: 'telegram:2' })).toEqual({
      status: 'forbidden',
    });
    createAgentGroup({
      id: 'other_agent',
      name: 'Other',
      folder: 'other_agent',
      created_at: now(),
    });
    expect(await injectLogicalChannelInbound({ ...input('web-req-0005'), agentGroupId: 'other_agent' })).toEqual({
      status: 'no_channel',
    });
    const { createLogicalChannel } = await import('../shared/db/logical-channels.js');
    createLogicalChannel({
      id: 'bare',
      name: 'Bare',
      kind: 'front',
      agent_group_id: 'course_agent',
      created_at: now(),
    });
    expect(await injectLogicalChannelInbound({ ...input('web-req-0006'), logicalChannelId: 'bare' })).toEqual({
      status: 'no_binding',
    });
    expect(mocks.requestWake).not.toHaveBeenCalled();
  });
});
