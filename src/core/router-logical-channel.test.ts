import fs from 'fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { closeDb, createAgentGroup, createMessagingGroup, getAgentGroup, getAuditEvents } from '../shared/db/index.js';
import { getDb } from '../shared/db/connection.js';
import type { InboundInterceptorFn } from '../shared/contracts/router-extension.js';
import { initMigratedTestDb } from '../shared/db/__tests__/migrated-test-db.js';

const mocks = vi.hoisted(() => ({
  subscribe: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  getChannelAdapter: vi.fn(),
}));

vi.mock('../shared/channels/channel-registry.js', () => ({
  getChannelAdapter: mocks.getChannelAdapter,
}));

vi.mock('./container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../shared/config.js', async () => {
  const actual = await vi.importActual('../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-logical-channel' };
});

const TEST_DIR = '/tmp/nanoclaw-test-logical-channel';
const PLATFORM_ID = 'telegram:-1000000000001';
const THREAD_ID = 'telegram:-1000000000001:9';

function now(): string {
  return new Date().toISOString();
}

async function bindChronicleTopic(): Promise<void> {
  const { createLogicalChannel, createLogicalChannelBinding } = await import('../shared/db/logical-channels.js');
  createLogicalChannel({
    id: 'chronicle',
    name: 'Chronicle',
    kind: 'front',
    agent_group_id: 'chronicle_agent',
    created_at: now(),
  });
  createLogicalChannelBinding({
    id: 'lcb-chronicle',
    logical_channel_id: 'chronicle',
    channel_type: 'telegram',
    platform_id: PLATFORM_ID,
    thread_id: THREAD_ID,
    role: 'primary',
    created_at: now(),
  });
}

async function routeTopicMessage(id: string, text: string): Promise<void> {
  const { routeInbound } = await import('./router.js');
  await routeInbound({
    channelType: 'telegram',
    platformId: PLATFORM_ID,
    threadId: THREAD_ID,
    message: {
      id,
      kind: 'chat-sdk',
      content: JSON.stringify({ sender: 'Wen Xia', text }),
      timestamp: now(),
    },
  });
}

describe('logical channel delivery', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    initMigratedTestDb();

    mocks.subscribe.mockClear();
    mocks.getChannelAdapter.mockReturnValue({
      name: 'telegram',
      channelType: 'telegram',
      supportsThreads: true,
      setup: vi.fn(),
      teardown: vi.fn(),
      isConnected: vi.fn().mockReturnValue(true),
      deliver: vi.fn(),
      subscribe: mocks.subscribe,
    });

    createMessagingGroup({
      id: 'mg-telegram',
      channel_type: 'telegram',
      platform_id: PLATFORM_ID,
      name: 'Telegram group',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    createAgentGroup({
      id: 'chronicle_agent',
      name: 'Chronicle',
      folder: 'chronicle_agent',
      created_at: now(),
    });
  });

  afterEach(() => {
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('subscribes a bound thread and leaves an active group without an unarchive audit row', async () => {
    await bindChronicleTopic();

    await routeTopicMessage('-1000000000001:106', 'follow-up');
    await new Promise((resolve) => setImmediate(resolve));

    expect(mocks.subscribe).toHaveBeenCalledWith(PLATFORM_ID, THREAD_ID);
    expect(getAgentGroup('chronicle_agent')?.archived_at).toBeNull();
    const audit = getAuditEvents({ agentGroupId: 'chronicle_agent' });
    expect(audit.find((a) => a.action === 'agent_group.auto_unarchive')).toBeUndefined();
  });

  it('clears archived_at, records an auto-unarchive audit row and still delivers to an archived group', async () => {
    const { setAgentGroupArchived } = await import('../shared/db/agent-groups.js');
    setAgentGroupArchived('chronicle_agent', '2026-07-01T00:00:00.000Z');
    expect(getAgentGroup('chronicle_agent')?.archived_at).toBe('2026-07-01T00:00:00.000Z');
    await bindChronicleTopic();

    await routeTopicMessage('-1000000000001:200', 'still here?');
    await new Promise((resolve) => setImmediate(resolve));

    expect(mocks.subscribe).toHaveBeenCalledWith(PLATFORM_ID, THREAD_ID);
    expect(getAgentGroup('chronicle_agent')?.archived_at).toBeNull();
    const audit = getAuditEvents({ agentGroupId: 'chronicle_agent' });
    const unarchiveEvent = audit.find((a) => a.action === 'agent_group.auto_unarchive');
    expect(unarchiveEvent).toBeDefined();
    expect(unarchiveEvent?.actor_kind).toBe('host');
    expect(unarchiveEvent?.status).toBe('succeeded');
    expect(unarchiveEvent?.target_id).toBe('chronicle_agent');
    expect(JSON.parse(unarchiveEvent?.metadata_json ?? '{}')).toMatchObject({
      reason: 'auto-unarchive-inbound',
      previousArchivedAt: '2026-07-01T00:00:00.000Z',
    });
  });

  it('records the adapter error text on routing.adapter-failed when subscribe rejects', async () => {
    mocks.subscribe.mockRejectedValueOnce(new Error('boom: adapter offline'));
    await bindChronicleTopic();

    await routeTopicMessage('-1000000000001:107', 'follow-up');
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const rows = getDb()
      .prepare(`SELECT detail_json FROM runtime_events WHERE kind = 'routing.adapter-failed'`)
      .all() as Array<{ detail_json: string }>;
    expect(rows).toHaveLength(1);
    const detail = JSON.parse(rows[0]!.detail_json) as Record<string, unknown>;
    expect(detail.error).toBe('boom: adapter offline');
    expect(detail.op).toBe('subscribe');
  });

  describe('interceptors on the logical-channel branch', () => {
    afterEach(async () => {
      const { installRouterExtensions } = await import('./router.js');
      installRouterExtensions({ interceptors: [] });
    });

    async function install(
      entries: Array<{
        name: string;
        branches: Array<'reply-target' | 'logical-channel' | 'fan-out'>;
        intercept: InboundInterceptorFn;
      }>,
    ): Promise<void> {
      const { installRouterExtensions } = await import('./router.js');
      installRouterExtensions({
        interceptors: entries.map((entry) => ({ ...entry, componentId: 'demo' })),
      });
    }

    async function topicSessionRows(): Promise<Array<{ kind: string; content: string }>> {
      const { findSessionForLogicalChannel } = await import('../shared/db/sessions.js');
      const session = findSessionForLogicalChannel('chronicle_agent', 'chronicle');
      if (!session) return [];
      const { openInboundDb } = await import('./session/session-manager.js');
      const db = openInboundDb('chronicle_agent', session.id);
      try {
        return db.prepare('SELECT kind, content FROM messages_in ORDER BY seq').all() as Array<{
          kind: string;
          content: string;
        }>;
      } finally {
        db.close();
      }
    }

    it('calls only interceptors that declare the branch, without a session, and a claim ends routing', async () => {
      await bindChronicleTopic();
      const replyOnly = vi.fn().mockResolvedValue({ handled: true });
      const onBranch = vi.fn().mockResolvedValue({ handled: true });
      await install([
        { name: 'reply-only', branches: ['reply-target'], intercept: replyOnly },
        { name: 'on-branch', branches: ['logical-channel'], intercept: onBranch },
      ]);

      await routeTopicMessage('-1000000000001:120', 'undo');

      expect(replyOnly).not.toHaveBeenCalled();
      expect(onBranch).toHaveBeenCalledTimes(1);
      expect(onBranch.mock.calls[0]![0]).toMatchObject({
        branch: 'logical-channel',
        session: null,
        text: 'undo',
        agentGroup: { id: 'chronicle_agent' },
      });
      expect(await topicSessionRows()).toEqual([]);
    });

    it('delivers a message no interceptor on the branch claims, as before', async () => {
      await bindChronicleTopic();
      const replyOnly = vi.fn().mockResolvedValue({ handled: true });
      await install([{ name: 'reply-only', branches: ['reply-target'], intercept: replyOnly }]);

      await routeTopicMessage('-1000000000001:121', 'undo');

      expect(replyOnly).not.toHaveBeenCalled();
      expect((await topicSessionRows()).map((row) => row.kind)).toEqual(['chat-sdk']);
    });

    it("resolves the branch's session when a claim asks for a task delivery", async () => {
      await bindChronicleTopic();
      await install([
        {
          name: 'task',
          branches: ['logical-channel'],
          intercept: vi.fn().mockResolvedValue({
            handled: true,
            deliverTask: { kind: 'demo_task', prompt: 'do it', content: { ref: 'x' }, turnText: 'undo' },
          }),
        },
      ]);

      await routeTopicMessage('-1000000000001:122', 'undo');

      const rows = await topicSessionRows();
      expect(rows.map((row) => row.kind)).toEqual(['task']);
      expect(JSON.parse(rows[0]!.content)).toMatchObject({ kind: 'demo_task', prompt: 'do it', ref: 'x' });
    });
  });
});
