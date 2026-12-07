import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { closeDb, createAgentGroup, createMessagingGroup, createMessagingGroupAgent } from '../../shared/db/index.js';
import { getDb } from '../../shared/db/connection.js';
import { createPendingApproval, createSession, getPendingApproval } from '../../shared/db/sessions.js';
import { builtInHostExtensions } from '../../extensions/index.js';
import { composeHostExtensions } from '../extension-runtime/compose.js';
import { buildApprovalActionTables } from '../extension-runtime/hooks/approval-actions.js';
import { composeHostResponseChain, createResponseDispatcher } from '../extension-runtime/hooks/response-handlers.js';
import { composeRouterPolicies } from '../extension-runtime/hooks/router.js';
import { publishApprovalActions, resetApprovalActionsForTest } from '../approvals/primitive.js';
import { addMember, hasMembershipRow } from './db/agent-group-members.js';
import { createPendingSenderApproval } from './db/pending-sender-approvals.js';
import { grantRole } from './db/user-roles.js';
import { createUser } from './db/users.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

vi.mock('../container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual('../../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-access-control-core' };
});

const TEST_DIR = '/tmp/nanoclaw-test-access-control-core';
const GROUP = 'ag-core';
const OTHER_GROUP = 'ag-other';

const now = () => new Date().toISOString();

async function installWithoutLogicalChannelSwitch() {
  const runtime = composeHostExtensions(builtInHostExtensions, {
    disabled: ['logical-channel-switch'],
    recordEvent: () => 'event',
  });
  const policies = composeRouterPolicies(runtime.routerPolicies);
  const { installRouterPolicies } = await import('../router.js');
  installRouterPolicies(policies);
  return { runtime, policies };
}

function seedGroup(policy: 'strict' | 'public', scope: 'all' | 'known' = 'all'): void {
  createMessagingGroup({
    id: 'mg-core',
    channel_type: 'telegram',
    platform_id: 'chat-core',
    name: 'Core chat',
    is_group: 1,
    unknown_sender_policy: policy,
    created_at: now(),
  });
  createMessagingGroupAgent({
    id: 'mga-core',
    messaging_group_id: 'mg-core',
    agent_group_id: GROUP,
    engage_mode: 'pattern',
    engage_pattern: '.',
    sender_scope: scope,
    ignored_message_policy: 'drop',
    session_mode: 'shared',
    priority: 0,
    created_at: now(),
  });
}

function from(senderId: string, text = 'hello', platformId = 'chat-core') {
  return {
    channelType: 'telegram',
    platformId,
    threadId: null,
    message: {
      id: `msg-${Math.random().toString(36).slice(2, 9)}`,
      kind: 'chat' as const,
      content: JSON.stringify({ senderId, senderName: senderId, text }),
      timestamp: now(),
      isMention: true,
    },
  };
}

const sessionCount = () => (getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n;
const droppedReasons = () =>
  (getDb().prepare('SELECT reason FROM unregistered_senders ORDER BY first_seen').all() as { reason: string }[]).map(
    (row) => row.reason,
  );
const droppedCount = () =>
  (getDb().prepare('SELECT COALESCE(SUM(message_count), 0) AS n FROM unregistered_senders').get() as { n: number }).n;

beforeEach(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(`${TEST_DIR}/groups`, { recursive: true });
  initMigratedTestDb();
  createAgentGroup({ id: GROUP, name: 'Core', folder: GROUP, created_at: now() });
  createAgentGroup({ id: OTHER_GROUP, name: 'Other', folder: OTHER_GROUP, created_at: now() });
  await installWithoutLogicalChannelSwitch();
});

afterEach(() => {
  closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('access control with logical-channel-switch disabled', () => {
  it('leaves the router without a request gate, and keeps both access gates', async () => {
    const { policies } = await installWithoutLogicalChannelSwitch();
    expect(policies).toEqual({});
  });

  it('refuses a sender nobody registered and does not start a session', async () => {
    seedGroup('strict');
    const { routeInbound } = await import('../router.js');
    const { wakeContainer } = await import('../container/container-runner.js');

    await routeInbound(from('telegram:stranger'));

    expect(sessionCount()).toBe(0);
    expect(wakeContainer).not.toHaveBeenCalled();
    expect(droppedCount()).toBeGreaterThan(0);
    expect(getDb().prepare("SELECT id FROM users WHERE id = 'telegram:stranger'").get()).toBeDefined();
    expect(hasMembershipRow('telegram:stranger', GROUP)).toBe(false);
  });

  it('admits an owner, a global admin, an admin of the wired group and a member; refuses an admin of another group', async () => {
    seedGroup('strict');
    for (const id of ['owner', 'gadmin', 'ladmin', 'member', 'oadmin']) {
      createUser({ id: `telegram:${id}`, kind: 'telegram', display_name: id, created_at: now() });
    }
    const grant = (id: string, role: 'owner' | 'admin', group: string | null) =>
      grantRole({ user_id: `telegram:${id}`, role, agent_group_id: group, granted_by: null, granted_at: now() });
    grant('owner', 'owner', null);
    grant('gadmin', 'admin', null);
    grant('ladmin', 'admin', GROUP);
    grant('oadmin', 'admin', OTHER_GROUP);
    addMember({ user_id: 'telegram:member', agent_group_id: GROUP, added_by: null, added_at: now() });
    const { routeInbound } = await import('../router.js');

    await routeInbound(from('telegram:oadmin'));
    expect(sessionCount()).toBe(0);
    expect(droppedCount()).toBeGreaterThan(0);

    for (const id of ['owner', 'gadmin', 'ladmin', 'member']) {
      const before = droppedCount();
      await routeInbound(from(`telegram:${id}`));
      expect(droppedCount(), `${id} must not be dropped`).toBe(before);
    }
    expect(sessionCount()).toBeGreaterThan(0);
  });

  it('applies sender_scope=known on a public channel: members pass, strangers do not', async () => {
    seedGroup('public', 'known');
    createUser({ id: 'telegram:member', kind: 'telegram', display_name: 'member', created_at: now() });
    addMember({ user_id: 'telegram:member', agent_group_id: GROUP, added_by: null, added_at: now() });
    const { routeInbound } = await import('../router.js');

    await routeInbound(from('telegram:stranger'));
    expect(sessionCount()).toBe(0);

    await routeInbound(from('telegram:member'));
    expect(sessionCount()).toBe(1);
  });

  it('fails closed when the user_roles table is missing', async () => {
    seedGroup('strict');
    createUser({ id: 'telegram:owner', kind: 'telegram', display_name: 'owner', created_at: now() });
    grantRole({ user_id: 'telegram:owner', role: 'owner', agent_group_id: null, granted_by: null, granted_at: now() });
    getDb().exec('DROP TABLE user_roles');
    const { routeInbound } = await import('../router.js');

    await routeInbound(from('telegram:owner'));

    expect(sessionCount()).toBe(0);
  });

  it('records no_agent_wired for a mention in an unwired channel and sends no registration card', async () => {
    createMessagingGroup({
      id: 'mg-unwired',
      channel_type: 'telegram',
      platform_id: 'chat-unwired',
      name: 'Unwired DM',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });
    const { routeInbound } = await import('../router.js');

    await routeInbound(from('telegram:stranger', 'hi', 'chat-unwired'));

    expect(droppedReasons()).toEqual(['no_agent_wired']);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM pending_channel_approvals').get()).toEqual({ n: 0 });
  });
});

describe('answers to cards with logical-channel-switch disabled', () => {
  it('has only the core steps, in the fixed order', async () => {
    const { runtime } = await installWithoutLogicalChannelSwitch();
    expect(
      composeHostResponseChain(runtime.responseHandlers).map((entry) => `${entry.componentId}/${entry.name}`),
    ).toEqual(['core:permissions/sender-approval', 'core:approvals/approvals', 'core:interactive/interactive']);
  });

  it('claims a sender-approval click: the approver admits the sender and the message is replayed', async () => {
    seedGroup('strict');
    createUser({ id: 'telegram:owner', kind: 'telegram', display_name: 'owner', created_at: now() });
    grantRole({ user_id: 'telegram:owner', role: 'owner', agent_group_id: null, granted_by: null, granted_at: now() });
    createUser({ id: 'telegram:newcomer', kind: 'telegram', display_name: 'newcomer', created_at: now() });
    const stranger = from('telegram:newcomer', 'let me in');
    createPendingSenderApproval({
      id: 'nsa-core-1',
      messaging_group_id: 'mg-core',
      agent_group_id: GROUP,
      sender_identity: 'telegram:newcomer',
      sender_name: 'newcomer',
      original_message: JSON.stringify(stranger),
      approver_user_id: 'telegram:owner',
      created_at: now(),
      title: 'Unknown sender',
      question: 'Let newcomer in?',
      options_json: '[]',
    });
    const { runtime } = await installWithoutLogicalChannelSwitch();
    const dispatch = createResponseDispatcher(composeHostResponseChain(runtime.responseHandlers));
    const click = (userId: string | null) => ({
      questionId: 'nsa-core-1',
      value: 'approve',
      userId,
      channelType: 'telegram',
      platformId: 'dm-owner',
      threadId: null,
    });

    await expect(dispatch(click('rando'))).resolves.toBe('claimed-without-ack');
    expect(hasMembershipRow('telegram:newcomer', GROUP)).toBe(false);

    await expect(dispatch(click('owner'))).resolves.toBe('acknowledge');
    expect(hasMembershipRow('telegram:newcomer', GROUP)).toBe(true);
    expect(sessionCount()).toBe(1);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM pending_sender_approvals').get()).toEqual({ n: 0 });
  });

  it('hands an approval-card click to the action the feature registered, and to nobody else', async () => {
    const applied = vi.fn().mockResolvedValue(undefined);
    const other = vi.fn().mockResolvedValue(undefined);
    const featureRuntime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'feature-a',
          setup(api) {
            api.addApprovalActions({
              componentId: 'feature-a',
              actions: [{ action: 'feature-a.apply', handledValues: ['approve'], handle: applied }],
            });
          },
        }),
        defineHostExtension({
          id: 'feature-b',
          setup(api) {
            api.addApprovalActions({
              componentId: 'feature-b',
              actions: [{ action: 'feature-b.apply', handledValues: ['approve'], handle: other }],
            });
          },
        }),
      ],
      { recordEvent: () => 'event' },
    );
    resetApprovalActionsForTest();
    const tables = buildApprovalActionTables(featureRuntime.approvalActions);
    publishApprovalActions({ handlers: tables.handlers, handledValues: tables.handledValues });

    createUser({ id: 'telegram:owner', kind: 'telegram', display_name: 'owner', created_at: now() });
    grantRole({ user_id: 'telegram:owner', role: 'owner', agent_group_id: null, granted_by: null, granted_at: now() });
    createSession({
      id: 'sess-core',
      agent_group_id: GROUP,
      messaging_group_id: null,
      thread_id: null,
      logical_channel_id: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: now(),
    });
    createPendingApproval({
      approval_id: 'appr-core-1',
      session_id: 'sess-core',
      request_id: 'req-1',
      action: 'feature-a.apply',
      payload: '{}',
      created_at: now(),
      agent_group_id: GROUP,
      title: 'apply',
      options_json: JSON.stringify(['approve', 'reject']),
    });

    const { runtime } = await installWithoutLogicalChannelSwitch();
    const dispatch = createResponseDispatcher(composeHostResponseChain(runtime.responseHandlers));
    await expect(
      dispatch({
        questionId: 'appr-core-1',
        value: 'approve',
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      }),
    ).resolves.toBe('acknowledge');

    expect(applied).toHaveBeenCalledTimes(1);
    expect(applied).toHaveBeenCalledWith(expect.objectContaining({ selectedOption: 'approve' }));
    expect(other).not.toHaveBeenCalled();
    expect(getPendingApproval('appr-core-1')).toBeUndefined();
  });
});
