import fs from 'fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { closeDb, createAgentGroup, createMessagingGroup, getDb } from '../shared/db/index.js';
import { createLogicalChannel, createLogicalChannelBinding } from '../shared/db/logical-channels.js';
import { getRuntimeEvents } from '../shared/db/runtime-events.js';
import type { InboundEvent } from '../shared/channels/adapter.js';
import { upsertUser } from './permissions/db/users.js';
import { grantRole } from './permissions/db/user-roles.js';
import { setDeliveryAdapter } from './delivery/delivery-adapter.js';
import { initMigratedTestDb } from '../shared/db/__tests__/migrated-test-db.js';

vi.mock('./container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('./permissions/user-dm.js', () => ({
  ensureUserDm: vi.fn(async (userId: string) => {
    const { getDb } = await import('../shared/db/connection.js');
    return getDb()
      .prepare(
        `SELECT mg.* FROM messaging_groups mg
           JOIN user_dms ud ON ud.messaging_group_id = mg.id
          WHERE ud.user_id = ?`,
      )
      .get(userId);
  }),
}));

vi.mock('../shared/config.js', async () => {
  const actual = await vi.importActual('../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-router-unbound-topic' };
});

const TEST_DIR = '/tmp/nanoclaw-test-router-unbound-topic';
const PLATFORM_ID = 'telegram:-1009990001';

function now(): string {
  return new Date().toISOString();
}

function seed(): void {
  createAgentGroup({ id: 'ag-a', name: 'A', folder: 'ag-a', created_at: now() });
  createMessagingGroup({
    id: 'mg-forum',
    channel_type: 'telegram',
    platform_id: PLATFORM_ID,
    name: 'forum',
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  createLogicalChannel({ id: 'lc-a', name: 'A', kind: 'front', agent_group_id: 'ag-a', created_at: now() });
  createLogicalChannelBinding({
    id: 'lcb-a',
    logical_channel_id: 'lc-a',
    channel_type: 'telegram',
    platform_id: PLATFORM_ID,
    thread_id: `${PLATFORM_ID}:1`,
    role: 'primary',
    created_at: now(),
  });
}

function seedOwner(opts: { dm: boolean }): void {
  upsertUser({ id: 'telegram:owner', kind: 'telegram', display_name: 'Owner', created_at: now() });
  grantRole({ user_id: 'telegram:owner', role: 'owner', agent_group_id: null, granted_by: null, granted_at: now() });
  if (!opts.dm) return;
  createMessagingGroup({
    id: 'mg-dm-owner',
    channel_type: 'telegram',
    platform_id: 'dm-owner',
    name: 'Owner DM',
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: now(),
  });
  getDb()
    .prepare('INSERT INTO user_dms (user_id, channel_type, messaging_group_id, resolved_at) VALUES (?, ?, ?, ?)')
    .run('telegram:owner', 'telegram', 'mg-dm-owner', now());
}

function unboundTopicMention(id = 'in-1'): InboundEvent {
  return {
    channelType: 'telegram',
    platformId: PLATFORM_ID,
    threadId: `${PLATFORM_ID}:2`,
    message: {
      id,
      kind: 'chat',
      content: JSON.stringify({ text: '@bot hello', sender: 'Alice', senderId: 'telegram:42' }),
      timestamp: now(),
      isMention: true,
    },
  };
}

function noBindingSeverities(): string[] {
  return getRuntimeEvents({ kinds: ['routing.dropped'] })
    .filter((e) => JSON.parse(e.detail_json).reason === 'no-binding')
    .map((e) => e.severity)
    .sort();
}

describe('router unbound logical-channel topic severity', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    initMigratedTestDb();
    seed();
  });

  afterEach(async () => {
    const { clearRouterPoliciesForTest } = await import('./router.js');
    clearRouterPoliciesForTest();
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('records info and asks the owner through the request gate', async () => {
    const { routeInbound, installRouterPolicies } = await import('./router.js');
    const gate = vi.fn().mockResolvedValue({ status: 'asked' });
    installRouterPolicies({ logicalChannelRequestGate: gate });

    await routeInbound(unboundTopicMention());

    expect(gate).toHaveBeenCalledTimes(1);
    expect(gate.mock.calls[0][0].id).toBe('mg-forum');
    await vi.waitFor(() => expect(noBindingSeverities()).toEqual(['info']));
  });

  it('records warn when no request gate is installed', async () => {
    const { routeInbound } = await import('./router.js');

    await routeInbound(unboundTopicMention());

    expect(noBindingSeverities()).toEqual(['warn']);
  });

  it('records warn when the request gate throws', async () => {
    const { routeInbound, installRouterPolicies } = await import('./router.js');
    installRouterPolicies({ logicalChannelRequestGate: vi.fn().mockRejectedValue(new Error('card send failed')) });

    await routeInbound(unboundTopicMention());

    await vi.waitFor(() => expect(noBindingSeverities()).toEqual(['warn']));
  });
});

describe('router unbound logical-channel topic severity with the real binding gate', () => {
  const deliver = vi.fn();

  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    initMigratedTestDb();
    seed();
    deliver.mockReset();
    deliver.mockResolvedValue('plat-msg-id');
    setDeliveryAdapter({ deliver });
    const { channelRequestPolicyContribution } =
      await import('../extensions/logical-channel-switch/channel-request-cards.js');
    const { installRouterPolicies } = await import('./router.js');
    installRouterPolicies(channelRequestPolicyContribution.policies);
  });

  afterEach(async () => {
    const { clearRouterPoliciesForTest } = await import('./router.js');
    clearRouterPoliciesForTest();
    setDeliveryAdapter(null);
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  async function settle(expected: string[]): Promise<void> {
    await vi.waitFor(() => expect(noBindingSeverities()).toEqual(expected));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(noBindingSeverities()).toEqual(expected);
  }

  it('records info once the binding card reaches the owner', async () => {
    seedOwner({ dm: true });
    const { routeInbound } = await import('./router.js');

    await routeInbound(unboundTopicMention());

    await settle(['info']);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('records info when a card for the topic is already waiting', async () => {
    seedOwner({ dm: true });
    const { routeInbound } = await import('./router.js');

    await routeInbound(unboundTopicMention('in-1'));
    await settle(['info']);
    await routeInbound(unboundTopicMention('in-2'));

    await settle(['info', 'info']);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('records warn when there is no owner or global admin', async () => {
    const { routeInbound } = await import('./router.js');

    await routeInbound(unboundTopicMention());

    await settle(['warn']);
    expect(deliver).not.toHaveBeenCalled();
  });

  it('records warn when the owner has no DM channel', async () => {
    seedOwner({ dm: false });
    const { routeInbound } = await import('./router.js');

    await routeInbound(unboundTopicMention());

    await settle(['warn']);
    expect(deliver).not.toHaveBeenCalled();
  });

  it('records warn when sending the binding card fails', async () => {
    seedOwner({ dm: true });
    deliver.mockRejectedValue(new Error('telegram refused'));
    const { routeInbound } = await import('./router.js');

    await routeInbound(unboundTopicMention());

    await settle(['warn']);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('records warn when no delivery adapter is wired', async () => {
    seedOwner({ dm: true });
    setDeliveryAdapter(null);
    const { routeInbound } = await import('./router.js');

    await routeInbound(unboundTopicMention());

    await settle(['warn']);
  });

  it('records warn when the endpoint has no front logical channel to offer', async () => {
    seedOwner({ dm: true });
    createMessagingGroup({
      id: 'mg-discord',
      channel_type: 'discord',
      platform_id: 'discord:guild:chan',
      name: 'discord',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    createLogicalChannel({ id: 'lc-sys', name: 'Sys', kind: 'system', agent_group_id: 'ag-a', created_at: now() });
    createLogicalChannelBinding({
      id: 'lcb-sys',
      logical_channel_id: 'lc-sys',
      channel_type: 'discord',
      platform_id: 'discord:guild:chan',
      thread_id: 'discord:guild:chan:t1',
      role: 'primary',
      created_at: now(),
    });
    getDb().prepare("DELETE FROM logical_channel_bindings WHERE id = 'lcb-a'").run();
    getDb().prepare("DELETE FROM logical_channels WHERE id = 'lc-a'").run();
    const { routeInbound } = await import('./router.js');

    await routeInbound({
      channelType: 'discord',
      platformId: 'discord:guild:chan',
      threadId: 'discord:guild:chan:t2',
      message: {
        id: 'in-d1',
        kind: 'chat',
        content: JSON.stringify({ text: '@bot hello', sender: 'Alice', senderId: 'discord:42' }),
        timestamp: now(),
        isMention: true,
      },
    });

    await settle(['warn']);
    expect(deliver).not.toHaveBeenCalled();
  });
});
