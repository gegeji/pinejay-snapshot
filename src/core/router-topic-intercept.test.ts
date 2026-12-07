import fs from 'fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { closeDb, createAgentGroup, createMessagingGroup, createMessagingGroupAgent } from '../shared/db/index.js';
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
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-router-topic' };
});

const TEST_DIR = '/tmp/nanoclaw-test-router-topic';
const PLATFORM_ID = 'telegram:-1001234';
const THREAD_ID = 'telegram:-1001234:388';

function now(): string {
  return new Date().toISOString();
}

function seedLegacyWiring(agentGroupIds: string[], messagingGroupId: string): void {
  createMessagingGroup({
    id: messagingGroupId,
    channel_type: 'telegram',
    platform_id: PLATFORM_ID,
    name: 'legacy-supergroup',
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  for (const agentGroupId of agentGroupIds) {
    createAgentGroup({
      id: agentGroupId,
      name: 'Test Agent',
      folder: agentGroupId,
      created_at: now(),
    });
    createMessagingGroupAgent({
      id: `mga-${agentGroupId}`,
      messaging_group_id: messagingGroupId,
      agent_group_id: agentGroupId,
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 100,
      created_at: now(),
    });
  }
}

function seedUser(handle: string, isOwner: boolean): void {
  createUser({ id: handle, kind: 'telegram', display_name: handle, created_at: now() });
  if (isOwner) {
    grantRole({ user_id: handle, role: 'owner', agent_group_id: null, granted_by: null, granted_at: now() });
  }
}

function buildEvent(senderHandle: string, text: string): object {
  return {
    channelType: 'telegram',
    platformId: PLATFORM_ID,
    threadId: THREAD_ID,
    message: {
      id: `msg-${Math.random().toString(36).slice(2)}`,
      kind: 'chat-sdk',
      content: JSON.stringify({ sender: senderHandle, senderId: senderHandle, text }),
      timestamp: now(),
    },
  };
}

beforeEach(async () => {
  const { routerHostCommands } = await import('./router.js');
  const { installHostCommands } = await import('../shared/host-ops/command-gate.js');
  installHostCommands(routerHostCommands);
});

describe('/topic admin command — fan-out path', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    initMigratedTestDb();
  });

  afterEach(() => {
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('opens the binding picker instead of delivering the text to the agent', async () => {
    const { routeInbound, installRouterPolicies } = await import('./router.js');
    const { wakeContainer } = await import('./container/container-runner.js');
    (wakeContainer as ReturnType<typeof vi.fn>).mockClear();

    const OWNER_HANDLE = 'telegram:owner_topic_1';
    seedLegacyWiring(['ag-topic-1'], 'mg-topic-1');
    seedUser(OWNER_HANDLE, true);
    const gate = vi.fn().mockResolvedValue(undefined);
    installRouterPolicies({ logicalChannelRequestGate: gate });

    await routeInbound(buildEvent(OWNER_HANDLE, '/topic') as never);

    expect(gate).toHaveBeenCalledTimes(1);
    expect(gate.mock.calls[0][0].id).toBe('mg-topic-1');
    expect(gate.mock.calls[0][1].threadId).toBe(THREAD_ID);
    expect(gate.mock.calls[0][2]).toBe('manage');
    expect(wakeContainer).not.toHaveBeenCalled();
  });

  it('normalizes /topic@Bot and opens the picker exactly once across wired agents', async () => {
    const { routeInbound, installRouterPolicies } = await import('./router.js');
    const { wakeContainer } = await import('./container/container-runner.js');
    (wakeContainer as ReturnType<typeof vi.fn>).mockClear();

    const OWNER_HANDLE = 'telegram:owner_topic_2';
    seedLegacyWiring(['ag-topic-2a', 'ag-topic-2b'], 'mg-topic-2');
    seedUser(OWNER_HANDLE, true);
    const gate = vi.fn().mockResolvedValue(undefined);
    installRouterPolicies({ logicalChannelRequestGate: gate });

    await routeInbound(buildEvent(OWNER_HANDLE, '/topic@NanoClawBot') as never);

    expect(gate).toHaveBeenCalledTimes(1);
    expect(wakeContainer).not.toHaveBeenCalled();
  });

  it('leaves /topic from a non-admin to the command gate — no picker', async () => {
    const { routeInbound, installRouterPolicies } = await import('./router.js');
    const { wakeContainer } = await import('./container/container-runner.js');
    (wakeContainer as ReturnType<typeof vi.fn>).mockClear();

    const STRANGER_HANDLE = 'telegram:stranger_topic_3';
    seedLegacyWiring(['ag-topic-3'], 'mg-topic-3');
    seedUser(STRANGER_HANDLE, false);
    const gate = vi.fn().mockResolvedValue(undefined);
    installRouterPolicies({ logicalChannelRequestGate: gate });

    await routeInbound(buildEvent(STRANGER_HANDLE, '/topic') as never);

    expect(gate).not.toHaveBeenCalled();
    expect(wakeContainer).not.toHaveBeenCalled();
  });

  it('does not intercept ordinary chat text that merely mentions topic', async () => {
    const { routeInbound, installRouterPolicies } = await import('./router.js');
    const { wakeContainer } = await import('./container/container-runner.js');
    (wakeContainer as ReturnType<typeof vi.fn>).mockClear();

    const OWNER_HANDLE = 'telegram:owner_topic_4';
    seedLegacyWiring(['ag-topic-4'], 'mg-topic-4');
    seedUser(OWNER_HANDLE, true);
    const gate = vi.fn().mockResolvedValue(undefined);
    installRouterPolicies({ logicalChannelRequestGate: gate });

    await routeInbound(buildEvent(OWNER_HANDLE, 'what topic are we on?') as never);

    expect(gate).not.toHaveBeenCalled();
    expect(wakeContainer).toHaveBeenCalledTimes(1);
  });
});
