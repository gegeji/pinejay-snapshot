import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, createAgentGroup, createMessagingGroup, createMessagingGroupAgent } from '../shared/db/index.js';
import { getDb } from '../shared/db/connection.js';
import { grantRole } from './permissions/db/user-roles.js';
import { createUser } from './permissions/db/users.js';
import { initMigratedTestDb } from '../shared/db/__tests__/migrated-test-db.js';

vi.mock('./container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../shared/config.js', async () => {
  const actual = await vi.importActual('../shared/config.js');
  return {
    ...actual,
    DATA_DIR: '/tmp/nanoclaw-test-router-curator',
    GROUPS_DIR: '/tmp/nanoclaw-test-router-curator/groups',
  };
});

const TEST_DIR = '/tmp/nanoclaw-test-router-curator';
const AGENT_GROUP_ID = 'ag-curator-cmd';
const PLATFORM_ID = 'telegram:3001';

function now(): string {
  return new Date().toISOString();
}

function seed(handle: string, isOwner: boolean): void {
  createAgentGroup({
    id: AGENT_GROUP_ID,
    name: 'Curator',
    folder: AGENT_GROUP_ID,
    created_at: now(),
  });
  createMessagingGroup({
    id: 'mg-curator-cmd',
    channel_type: 'telegram',
    platform_id: PLATFORM_ID,
    name: 'test-dm',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  createMessagingGroupAgent({
    id: 'mga-curator-cmd',
    messaging_group_id: 'mg-curator-cmd',
    agent_group_id: AGENT_GROUP_ID,
    engage_mode: 'pattern',
    engage_pattern: '.',
    sender_scope: 'all',
    ignored_message_policy: 'drop',
    session_mode: 'shared',
    priority: 100,
    created_at: now(),
  });
  createUser({ id: handle, kind: 'telegram', display_name: handle, created_at: now() });
  if (isOwner) {
    grantRole({ user_id: handle, role: 'owner', agent_group_id: null, granted_by: null, granted_at: now() });
  }
}

function event(handle: string, text: string): object {
  return {
    channelType: 'telegram',
    platformId: PLATFORM_ID,
    threadId: null,
    message: {
      id: `msg-${Math.random().toString(36).slice(2)}`,
      kind: 'chat-sdk',
      content: JSON.stringify({ sender: handle, senderId: handle, text }),
      timestamp: now(),
    },
  };
}

async function repliesFor(): Promise<string[]> {
  const session = getDb().prepare('SELECT id FROM sessions WHERE agent_group_id = ?').get(AGENT_GROUP_ID) as
    { id: string } | undefined;
  if (!session) return [];
  const { readHostOutboundPending } = await import('./session/session-manager.js');
  return readHostOutboundPending(AGENT_GROUP_ID, session.id).map(
    (entry) => JSON.parse(entry.message.content).text as string,
  );
}

beforeEach(async () => {
  const { routerHostCommands } = await import('./router.js');
  const { installHostCommands } = await import('../shared/host-ops/command-gate.js');
  const { composeHostExtensions } = await import('./extension-runtime/compose.js');
  const { retrospectiveHostExtension } = await import('../extensions/retrospective/extension.js');
  const runtime = composeHostExtensions([retrospectiveHostExtension], { recordEvent: () => 'e' });
  installHostCommands([...routerHostCommands, ...runtime.commands.map((entry) => entry.command)]);
});

describe('/curator admin command', () => {
  beforeEach(() => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    fs.mkdirSync(path.join(TEST_DIR, 'groups'), { recursive: true });
    initMigratedTestDb();
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('answers an owner with the removal notice on the Host, without waking the container', async () => {
    const { routeInbound } = await import('./router.js');
    const { wakeContainer } = await import('./container/container-runner.js');
    (wakeContainer as ReturnType<typeof vi.fn>).mockClear();
    const owner = 'telegram:curator_owner';
    seed(owner, true);

    await routeInbound(event(owner, '/curator') as never);
    await routeInbound(event(owner, '/curator run') as never);

    expect(wakeContainer).not.toHaveBeenCalled();
    expect(await repliesFor()).toEqual([
      'Skill 整理器已删除，不再检查或归档 Skill。',
      'Skill 整理器已删除，不再检查或归档 Skill。',
    ]);
    expect(fs.existsSync(path.join(TEST_DIR, 'groups', AGENT_GROUP_ID, '.skill-curator'))).toBe(false);
  });

  it('denies a non-admin sender at the command gate', async () => {
    const { routeInbound } = await import('./router.js');
    const stranger = 'telegram:curator_stranger';
    seed(stranger, false);

    await routeInbound(event(stranger, '/curator run') as never);

    const replies = await repliesFor();
    expect(replies).toEqual(['这个操作只有管理员可以用。']);
  });

  it('runs fan-out interceptors per engaging agent without a session, after the command gate', async () => {
    seed('telegram:owner', true);
    const { installRouterExtensions, routeInbound } = await import('./router.js');
    const onFanOut = vi.fn().mockResolvedValue({ handled: true });
    const replyOnly = vi.fn().mockResolvedValue({ handled: true });
    installRouterExtensions({
      interceptors: [
        { name: 'reply-only', branches: ['reply-target'], intercept: replyOnly, componentId: 'demo' },
        { name: 'fan-out', branches: ['fan-out'], intercept: onFanOut, componentId: 'demo' },
      ],
    });
    try {
      await routeInbound(event('telegram:owner', 'undo') as never);
      expect(replyOnly).not.toHaveBeenCalled();
      expect(onFanOut).toHaveBeenCalledTimes(1);
      expect(onFanOut.mock.calls[0]![0]).toMatchObject({
        branch: 'fan-out',
        session: null,
        text: 'undo',
        agentGroup: { id: AGENT_GROUP_ID },
      });
      expect(getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 });

      await routeInbound(event('telegram:owner', '/curator') as never);
      expect(onFanOut).toHaveBeenCalledTimes(1);
    } finally {
      installRouterExtensions({ interceptors: [] });
    }
  });

  it('routes the message to the agent when an interceptor throws, and records the failure', async () => {
    seed('telegram:owner', true);
    const { installRouterExtensions, routeInbound } = await import('./router.js');
    const { composeHostExtensions } = await import('./extension-runtime/compose.js');
    const { defineHostExtension } = await import('../shared/contracts/host-extension.js');
    const { wakeContainer } = await import('./container/container-runner.js');
    (wakeContainer as ReturnType<typeof vi.fn>).mockClear();
    const recordEvent = vi.fn(() => 'event-1');
    const runtime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'broken',
          setup(api) {
            api.addRouterExtensions({
              componentId: 'broken',
              interceptors: [
                {
                  name: 'claim',
                  branches: ['fan-out'],
                  intercept: async () => {
                    throw new Error('interceptor broke');
                  },
                },
              ],
            });
          },
        }),
      ],
      { recordEvent },
    );
    installRouterExtensions({
      interceptors: runtime.routerExtensions.flatMap((contribution) =>
        (contribution.interceptors ?? []).map((entry) => ({
          ...entry,
          branches: entry.branches ?? ['reply-target'],
          componentId: contribution.componentId,
        })),
      ),
    });
    try {
      await routeInbound(event('telegram:owner', 'hello there') as never);

      const session = getDb().prepare('SELECT id FROM sessions WHERE agent_group_id = ?').get(AGENT_GROUP_ID) as
        { id: string } | undefined;
      expect(session).toBeDefined();
      const { openInboundDb } = await import('./session/session-manager.js');
      const inDb = openInboundDb(AGENT_GROUP_ID, session!.id);
      try {
        const rows = inDb.prepare("SELECT content FROM messages_in WHERE kind = 'chat-sdk'").all() as {
          content: string;
        }[];
        expect(rows.map((row) => JSON.parse(row.content).text)).toEqual(['hello there']);
      } finally {
        inDb.close();
      }
      expect(wakeContainer).toHaveBeenCalled();
      expect(recordEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          detail: expect.objectContaining({
            kind: 'extension.handler-failed',
            componentId: 'broken',
            hook: 'inbound/claim',
          }),
        }),
      );
    } finally {
      installRouterExtensions({ interceptors: [] });
    }
  });
});
