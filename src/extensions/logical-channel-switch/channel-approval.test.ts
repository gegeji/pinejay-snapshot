import fs from 'fs';
import path from 'node:path';
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import { closeDb } from '../../shared/db/index.js';
import { createAgentGroup } from '../../shared/db/agent-groups.js';
import { createLogicalChannel, createLogicalChannelBinding } from '../../shared/db/logical-channels.js';
import { createMessagingGroup, getMessagingGroupByPlatform } from '../../shared/db/messaging-groups.js';
import { upsertUser } from '../../core/permissions/db/users.js';
import { grantRole } from '../../core/permissions/db/user-roles.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';
import type { HostExtensionAPI } from '../../shared/contracts/host-extension.js';

async function builtInResponseHandlerChain() {
  const { composeHostResponseChain } = await import('../../core/extension-runtime/hooks/response-handlers.js');
  const { builtInHostRegistrations } = await import('../../core/extension-runtime/built-in-registrations.js');
  return composeHostResponseChain(builtInHostRegistrations.responseHandlers);
}

vi.mock('../../core/container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

const deliverMock = vi.fn().mockResolvedValue('plat-msg-id');
vi.mock('../../core/delivery/delivery-adapter.js', () => ({
  getDeliveryAdapter: () => ({ deliver: deliverMock }),
}));

vi.mock('../../core/permissions/user-dm.js', () => ({
  ensureUserDm: vi.fn(async (userId: string) => {
    const { getDb } = await import('../../shared/db/connection.js');
    const row = getDb()
      .prepare(
        `SELECT mg.* FROM messaging_groups mg
           JOIN user_dms ud ON ud.messaging_group_id = mg.id
          WHERE ud.user_id = ?`,
      )
      .get(userId);
    return row;
  }),
}));

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual('../../shared/config.js');
  return {
    ...actual,
    DATA_DIR: '/tmp/nanoclaw-test-channel-approval',
    GROUPS_DIR: '/tmp/nanoclaw-test-channel-approval/groups',
  };
});

const TEST_DIR = '/tmp/nanoclaw-test-channel-approval';

function now() {
  return new Date().toISOString();
}

beforeAll(async () => {
  await import('../../core/router.js');
  await builtInResponseHandlerChain();
}, 60_000);

beforeEach(async () => {
  vi.stubEnv('CODEX_MODEL', 'gpt-5.5');
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initMigratedTestDb();

  const { channelRequestPolicyContribution } = await import('./channel-request-cards.js');
  const { installRouterPolicies } = await import('../../core/router.js');
  installRouterPolicies(channelRequestPolicyContribution.policies);

  createAgentGroup({ id: 'ag-1', name: 'Andy', folder: 'andy', created_at: now() });
  createAgentGroup({ id: 'guest_chat', name: '访客', folder: 'guest_chat', created_at: now() });

  upsertUser({ id: 'telegram:owner', kind: 'telegram', display_name: 'Owner', created_at: now() });
  grantRole({
    user_id: 'telegram:owner',
    role: 'owner',
    agent_group_id: null,
    granted_by: null,
    granted_at: now(),
  });

  createMessagingGroup({
    id: 'mg-dm-owner',
    channel_type: 'telegram',
    platform_id: 'dm-owner',
    name: 'Owner DM',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  const { getDb } = await import('../../shared/db/connection.js');
  getDb()
    .prepare(
      `INSERT INTO user_dms (user_id, channel_type, messaging_group_id, resolved_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run('telegram:owner', 'telegram', 'mg-dm-owner', now());

  deliverMock.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

function groupMention(platformId: string, text = '@bot hello', extraContent: Record<string, unknown> = {}) {
  return {
    channelType: 'telegram',
    platformId,
    threadId: 'thread-1',
    message: {
      id: `msg-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'chat' as const,
      content: JSON.stringify({ senderId: 'caller', senderName: 'Caller', text, ...extraContent }),
      timestamp: now(),
      isMention: true,
    },
  };
}

function groupMentionInThread(
  platformId: string,
  threadId: string,
  text = '@bot hello',
  extraContent: Record<string, unknown> = {},
) {
  return {
    ...groupMention(platformId, text, extraContent),
    threadId,
  };
}

function dmEvent(platformId: string, text = 'hello') {
  return {
    channelType: 'telegram',
    platformId,
    threadId: null,
    message: {
      id: `msg-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'chat' as const,
      content: JSON.stringify({ senderId: 'stranger', senderName: 'Stranger', text }),
      timestamp: now(),
      isMention: true,
    },
  };
}

beforeEach(async () => {
  const { routerHostCommands } = await import('../../core/router.js');
  const { installHostCommands } = await import('../../shared/host-ops/command-gate.js');
  installHostCommands(routerHostCommands);
});

describe('unknown-channel registration flow', () => {
  it('delivers an approval card on mention into an unwired group', async () => {
    const { routeInbound } = await import('../../core/router.js');
    await routeInbound(groupMention('chat-new'));
    await new Promise((r) => setTimeout(r, 10));

    expect(deliverMock).toHaveBeenCalledTimes(1);
    const [channel, platformId, thread, kind, content] = deliverMock.mock.calls[0];
    expect(channel).toBe('telegram');
    expect(platformId).toBe('dm-owner');
    expect(thread).toBeNull();
    expect(kind).toBe('chat-sdk');
    const payload = JSON.parse(content as string);
    expect(payload.type).toBe('ask_question');
    expect(payload.question).toContain('Caller');
    expect(payload.options.map((option: { value: string }) => option.value)).toEqual(['reject']);

    const { getDb } = await import('../../shared/db/connection.js');
    const rows = getDb().prepare('SELECT * FROM pending_channel_approvals').all() as Array<{
      messaging_group_id: string;
    }>;
    expect(rows).toHaveLength(1);
  });

  it('delivers a card on DM too (non-threaded event)', async () => {
    const { routeInbound } = await import('../../core/router.js');
    await routeInbound(dmEvent('dm-new-user'));
    await new Promise((r) => setTimeout(r, 10));

    expect(deliverMock).toHaveBeenCalledTimes(1);
    const { getDb } = await import('../../shared/db/connection.js');
    const count = (getDb().prepare('SELECT COUNT(*) AS c FROM pending_channel_approvals').get() as { c: number }).c;
    expect(count).toBe(1);
  });

  it('dedups a second mention while the card is pending', async () => {
    const { routeInbound } = await import('../../core/router.js');
    await routeInbound(groupMention('chat-busy'));
    await new Promise((r) => setTimeout(r, 10));
    await routeInbound(groupMention('chat-busy', '@bot still here'));
    await new Promise((r) => setTimeout(r, 10));

    expect(deliverMock).toHaveBeenCalledTimes(1);
    const { getDb } = await import('../../shared/db/connection.js');
    const count = (getDb().prepare('SELECT COUNT(*) AS c FROM pending_channel_approvals').get() as { c: number }).c;
    expect(count).toBe(1);
  });

  it('connecting in the panel creates wiring, admits the triggering sender and replays', async () => {
    const { routeInbound } = await import('../../core/router.js');
    const { wakeContainer } = await import('../../core/container/container-runner.js');
    (wakeContainer as unknown as ReturnType<typeof vi.fn>).mockClear();

    const { recordObserved } = await import('../../shared/db/inbound-journal.js');
    const mention = groupMention('chat-approve');
    recordObserved(mention);
    await routeInbound(mention);
    await new Promise((r) => setTimeout(r, 10));

    const { getDb } = await import('../../shared/db/connection.js');
    const pending = getDb().prepare('SELECT messaging_group_id FROM pending_channel_approvals').get() as {
      messaging_group_id: string;
    };
    expect(pending).toBeDefined();

    const { connectChannelRequest } = await import('./channel-requests.js');
    expect(await connectChannelRequest(pending.messaging_group_id, 'guest_chat', 'website:owner')).toBeNull();

    const mga = getDb()
      .prepare('SELECT * FROM messaging_group_agents WHERE messaging_group_id = ?')
      .get(pending.messaging_group_id) as {
      engage_mode: string;
      engage_pattern: string | null;
      sender_scope: string;
      ignored_message_policy: string;
      agent_group_id: string;
    };
    expect(mga).toBeDefined();
    expect(mga.engage_mode).toBe('mention-sticky');
    expect(mga.engage_pattern).toBeNull();
    expect(mga.sender_scope).toBe('known');
    expect(mga.ignored_message_policy).toBe('accumulate');
    expect(mga.agent_group_id).toBe('guest_chat');

    const member = getDb()
      .prepare('SELECT 1 AS x FROM agent_group_members WHERE user_id = ? AND agent_group_id = ?')
      .get('telegram:caller', 'guest_chat');
    expect(member).toBeDefined();

    const stillPending = (getDb().prepare('SELECT COUNT(*) AS c FROM pending_channel_approvals').get() as { c: number })
      .c;
    expect(stillPending).toBe(0);
    expect(wakeContainer).toHaveBeenCalled();
    const { inboundTextCopiesByPlatformMessageId } = await import('../../shared/db/inbound-text-copies.js');
    expect(inboundTextCopiesByPlatformMessageId(mention.message.id)).toHaveLength(1);
  });

  it('connecting a DM in the panel wires with pattern="." defaults', async () => {
    const { routeInbound } = await import('../../core/router.js');

    await routeInbound(dmEvent('dm-approve-user'));
    await new Promise((r) => setTimeout(r, 10));

    const { getDb } = await import('../../shared/db/connection.js');
    const pending = getDb().prepare('SELECT messaging_group_id FROM pending_channel_approvals').get() as {
      messaging_group_id: string;
    };

    const { connectChannelRequest } = await import('./channel-requests.js');
    expect(await connectChannelRequest(pending.messaging_group_id, 'guest_chat', 'website:owner')).toBeNull();

    const mga = getDb()
      .prepare('SELECT engage_mode, engage_pattern FROM messaging_group_agents WHERE messaging_group_id = ?')
      .get(pending.messaging_group_id) as { engage_mode: string; engage_pattern: string };
    expect(mga.engage_mode).toBe('pattern');
    expect(mga.engage_pattern).toBe('.');
  });

  it('deny → sets denied_at; future mentions drop silently without a second card', async () => {
    const { routeInbound } = await import('../../core/router.js');
    const responseChain = await builtInResponseHandlerChain();

    await routeInbound(groupMention('chat-deny'));
    await new Promise((r) => setTimeout(r, 10));
    const { getDb } = await import('../../shared/db/connection.js');
    const pending = getDb().prepare('SELECT messaging_group_id FROM pending_channel_approvals').get() as {
      messaging_group_id: string;
    };

    for (const { handle: handler } of responseChain) {
      const claimed = await handler({
        questionId: pending.messaging_group_id,
        value: 'reject',
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed !== 'unclaimed') break;
    }

    const mg = getMessagingGroupByPlatform('telegram', 'chat-deny');
    expect(mg?.denied_at).not.toBeNull();
    expect(mg?.denied_at).toBeTruthy();
    const mgaCount = (
      getDb()
        .prepare('SELECT COUNT(*) AS c FROM messaging_group_agents WHERE messaging_group_id = ?')
        .get(pending.messaging_group_id) as { c: number }
    ).c;
    expect(mgaCount).toBe(0);

    deliverMock.mockClear();
    await routeInbound(groupMention('chat-deny', '@bot please'));
    await new Promise((r) => setTimeout(r, 10));
    expect(deliverMock).not.toHaveBeenCalled();
    const stillPending = (getDb().prepare('SELECT COUNT(*) AS c FROM pending_channel_approvals').get() as { c: number })
      .c;
    expect(stillPending).toBe(0);
  });

  it('keeps no text copy of a refused chat and only counts its later messages', async () => {
    const { routeInbound } = await import('../../core/router.js');
    const { recordObserved } = await import('../../shared/db/inbound-journal.js');
    const responseChain = await builtInResponseHandlerChain();
    const { getDb } = await import('../../shared/db/connection.js');
    const copies = () =>
      (
        getDb().prepare("SELECT COUNT(*) AS c FROM inbound_text_copies WHERE platform_id = 'dm-refused'").get() as {
          c: number;
        }
      ).c;

    const first = dmEvent('dm-refused', 'first try');
    recordObserved(first);
    await routeInbound(first);
    await new Promise((r) => setTimeout(r, 10));
    expect(copies()).toBe(0);
    const pending = getDb().prepare('SELECT messaging_group_id FROM pending_channel_approvals').get() as {
      messaging_group_id: string;
    };
    for (const { handle: handler } of responseChain) {
      const claimed = await handler({
        questionId: pending.messaging_group_id,
        value: 'reject',
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed !== 'unclaimed') break;
    }

    for (const text of ['again', 'and again']) {
      const later = dmEvent('dm-refused', text);
      recordObserved(later);
      await routeInbound(later);
    }
    expect(copies()).toBe(0);
    const sender = getDb()
      .prepare("SELECT reason, message_count FROM unregistered_senders WHERE platform_id = 'dm-refused'")
      .get() as { reason: string; message_count: number };
    expect(sender).toEqual({ reason: 'denied_by_owner', message_count: 3 });
    const events = getDb()
      .prepare("SELECT COUNT(*) AS c FROM runtime_events WHERE summary = 'Routing dropped (denied-by-owner)'")
      .get() as { c: number };
    expect(events.c).toBe(0);
  });

  it('rejects clicks from an unauthorized user (prevents self-admit via forwarded card)', async () => {
    const { routeInbound } = await import('../../core/router.js');
    const responseChain = await builtInResponseHandlerChain();

    await routeInbound(groupMention('chat-unauth'));
    await new Promise((r) => setTimeout(r, 10));
    const { getDb } = await import('../../shared/db/connection.js');
    const pending = getDb().prepare('SELECT messaging_group_id FROM pending_channel_approvals').get() as {
      messaging_group_id: string;
    };

    for (const { handle: handler } of responseChain) {
      const claimed = await handler({
        questionId: pending.messaging_group_id,
        value: 'approve',
        userId: 'random-bystander',
        channelType: 'telegram',
        platformId: 'dm-random',
        threadId: null,
      });
      if (claimed !== 'unclaimed') break;
    }

    const mgaCount = (
      getDb()
        .prepare('SELECT COUNT(*) AS c FROM messaging_group_agents WHERE messaging_group_id = ?')
        .get(pending.messaging_group_id) as { c: number }
    ).c;
    expect(mgaCount).toBe(0);
    const stillPending = (getDb().prepare('SELECT COUNT(*) AS c FROM pending_channel_approvals').get() as { c: number })
      .c;
    expect(stillPending).toBe(1);
  });
});

describe('channel requests after the panel took over connecting', () => {
  async function pendingFor(platformId: string, event = dmEvent(platformId)) {
    const { routeInbound } = await import('../../core/router.js');
    await routeInbound(event);
    await new Promise((r) => setTimeout(r, 10));
    const { getMessagingGroupByPlatform: byPlatform } = await import('../../shared/db/messaging-groups.js');
    return byPlatform('telegram', platformId)!.id;
  }

  it('does not connect anything when an old card is clicked Approve', async () => {
    const responseChain = await builtInResponseHandlerChain();
    const mgId = await pendingFor('dm-old-card');
    for (const { handle: handler } of responseChain) {
      const claimed = await handler({
        questionId: mgId,
        value: 'approve',
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed !== 'unclaimed') break;
    }
    const { getDb } = await import('../../shared/db/connection.js');
    expect(
      getDb().prepare('SELECT COUNT(*) AS c FROM messaging_group_agents WHERE messaging_group_id = ?').get(mgId),
    ).toEqual({ c: 0 });
    expect(getDb().prepare('SELECT COUNT(*) AS c FROM pending_channel_approvals').get()).toEqual({ c: 1 });
    const { channelRequestsView } = await import('./channel-requests.js');
    expect(channelRequestsView().records.map((record) => record.outcome)).toEqual(['approve-refused', 'card-sent']);
  });

  it('sends at most three stranger cards a day and records the rest once per chat', async () => {
    for (const id of ['dm-a', 'dm-b', 'dm-c', 'dm-d']) await pendingFor(id);
    await pendingFor('dm-d', dmEvent('dm-d', 'again'));
    expect(deliverMock).toHaveBeenCalledTimes(3);
    const { getDb } = await import('../../shared/db/connection.js');
    expect(getDb().prepare('SELECT COUNT(*) AS c FROM pending_channel_approvals').get()).toEqual({ c: 3 });
    const { channelRequestsView } = await import('./channel-requests.js');
    const view = channelRequestsView();
    expect(view.cardsToday).toBe(3);
    expect(view.records.filter((record) => record.outcome === 'card-limit')).toHaveLength(1);
  });

  it('keeps the daily card limit when many strangers write at the same moment', async () => {
    const { routeInbound } = await import('../../core/router.js');
    await Promise.all(Array.from({ length: 8 }, (_, i) => routeInbound(dmEvent(`dm-burst-${i}`))));
    await new Promise((r) => setTimeout(r, 20));
    expect(deliverMock).toHaveBeenCalledTimes(3);
    const { getDb } = await import('../../shared/db/connection.js');
    expect(getDb().prepare('SELECT COUNT(*) AS c FROM pending_channel_approvals').get()).toEqual({ c: 3 });
  });

  it('refuses to connect a stranger chat to any agent but the guest, writing no wiring, member or destination', async () => {
    const mgId = await pendingFor('dm-other-agent');
    const { channelRequestsView, connectChannelRequest } = await import('./channel-requests.js');
    expect(channelRequestsView().agents.map((agent) => agent.id)).toEqual(['guest_chat']);
    expect(await connectChannelRequest(mgId, 'ag-1', 'website:owner')).toBe('access_denied');
    const { getDb } = await import('../../shared/db/connection.js');
    const count = (sql: string, ...args: string[]) =>
      (
        getDb()
          .prepare(sql)
          .get(...args) as { c: number }
      ).c;
    expect(count('SELECT COUNT(*) AS c FROM messaging_group_agents WHERE messaging_group_id = ?', mgId)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM agent_destinations WHERE target_id = ?', mgId)).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM agent_group_members WHERE agent_group_id = 'ag-1'")).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM sessions WHERE agent_group_id = 'ag-1'")).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM pending_channel_approvals WHERE messaging_group_id = ?', mgId)).toBe(1);
    expect(channelRequestsView().records.map((record) => record.outcome)).toEqual(['card-sent']);

    expect(await connectChannelRequest(mgId, 'guest_chat', 'website:owner')).toBeNull();
    expect(
      getDb().prepare('SELECT agent_group_id FROM messaging_group_agents WHERE messaging_group_id = ?').get(mgId),
    ).toEqual({ agent_group_id: 'guest_chat' });
  });

  it('offers no agent and connects nothing while the guest agent is archived', async () => {
    const { setAgentGroupArchived } = await import('../../shared/db/agent-groups.js');
    setAgentGroupArchived('guest_chat', now());
    const mgId = await pendingFor('dm-archived');
    const { channelRequestsView, connectChannelRequest } = await import('./channel-requests.js');
    expect(channelRequestsView().agents).toEqual([]);
    expect(await connectChannelRequest(mgId, 'guest_chat', 'website:owner')).toBe('agent_unavailable');
    const { getDb } = await import('../../shared/db/connection.js');
    expect(
      getDb().prepare('SELECT COUNT(*) AS c FROM messaging_group_agents WHERE messaging_group_id = ?').get(mgId),
    ).toEqual({ c: 0 });
  });

  it('lists the waiting chat with its first message and counts what an ignored chat sends later', async () => {
    const mgId = await pendingFor('dm-listed', dmEvent('dm-listed', 'are you an assistant?'));
    const { channelRequestsView, ignoreChannelRequest } = await import('./channel-requests.js');
    expect(channelRequestsView().pending).toEqual([
      expect.objectContaining({
        messagingGroupId: mgId,
        chatKind: 'dm',
        senderName: 'Stranger',
        firstMessage: 'are you an assistant?',
      }),
    ]);
    expect(ignoreChannelRequest(mgId, 'website:owner')).toBeNull();
    await pendingFor('dm-listed', dmEvent('dm-listed', 'hello?'));
    await pendingFor('dm-listed', dmEvent('dm-listed', 'hello??'));
    const ignored = channelRequestsView().records.find((record) => record.outcome === 'ignored');
    expect(ignored?.laterMessages).toBe(2);
    expect(channelRequestsView().pending).toEqual([]);
  });

  async function twoStrangersOnTheGuest() {
    const { bootstrapGuestAgent } = await import('./guest-agent.js');
    bootstrapGuestAgent({
      agent: { initGroupFolder: () => undefined },
      settings: { get: (key: string) => (key === 'CODEX_MODEL' ? 'gpt-test-model' : undefined) },
    } as unknown as HostExtensionAPI<'agent'>);
    const { connectChannelRequest } = await import('./channel-requests.js');
    const strangerDm = (platformId: string, senderId: string, senderName: string) => {
      const event = dmEvent(platformId);
      return { ...event, message: { ...event.message, content: JSON.stringify({ senderId, senderName, text: 'hi' }) } };
    };
    const aliceChat = await pendingFor('dm-alice', strangerDm('dm-alice', 'alice', 'Alice'));
    const bobChat = await pendingFor('dm-bob', strangerDm('dm-bob', 'bob', 'Bob'));
    expect(await connectChannelRequest(aliceChat, 'guest_chat', 'website:owner')).toBeNull();
    expect(await connectChannelRequest(bobChat, 'guest_chat', 'website:owner')).toBeNull();
    const { updateMessagingGroup } = await import('../../shared/db/messaging-groups.js');
    updateMessagingGroup(bobChat, { name: 'Bob Private' });
    const { getSessionsByAgentGroup } = await import('../../shared/db/sessions.js');
    const aliceSession = getSessionsByAgentGroup('guest_chat').find((s) => s.messaging_group_id === aliceChat);
    if (!aliceSession) throw new Error('connecting the stranger chat opened no guest session');
    return { aliceSession };
  }

  it('lists only its own chat as a destination for a stranger session on the shared guest agent', async () => {
    const { aliceSession } = await twoStrangersOnTheGuest();
    const { writeDestinations } = await import('../../core/destinations/write-destinations.js');
    writeDestinations(aliceSession);
    const { openInboundDb } = await import('../../core/session/session-manager.js');
    const db = openInboundDb('guest_chat', aliceSession.id);
    const destinations = db.prepare('SELECT display_name, platform_id FROM destinations').all();
    db.close();
    expect(destinations).toContainEqual(expect.objectContaining({ platform_id: 'dm-alice' }));
    expect(destinations).not.toContainEqual(expect.objectContaining({ platform_id: 'dm-bob' }));
    expect(destinations).not.toContainEqual(expect.objectContaining({ display_name: 'Bob Private' }));
  });

  it('does not deliver a stranger session message addressed to another stranger chat on the guest agent', async () => {
    const { aliceSession } = await twoStrangersOnTheGuest();
    const { outboundDbPath, openInboundDb } = await import('../../core/session/session-manager.js');
    const Database = (await import('better-sqlite3')).default;
    const outDb = new Database(outboundDbPath('guest_chat', aliceSession.id));
    outDb
      .prepare(
        `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
         VALUES ('out-to-bob', datetime('now'), 'chat', 'dm-bob', 'telegram', ?)`,
      )
      .run(JSON.stringify({ text: 'hello from Alice' }));
    outDb.close();
    deliverMock.mockClear();

    const { deliverSessionMessages } = await import('../../core/delivery/delivery.js');
    await deliverSessionMessages(aliceSession);

    expect(deliverMock.mock.calls.map((call) => call[1])).not.toContain('dm-bob');
    const { getDeliveryStates } = await import('../../shared/db/session-db.js');
    const inDb = openInboundDb('guest_chat', aliceSession.id);
    const state = getDeliveryStates(inDb).get('out-to-bob');
    inDb.close();
    expect(state).toMatchObject({ status: 'cancelled' });
    expect(state?.last_error).toContain('unauthorized channel destination');
  });
});

describe('unbound logical-channel binding flow', () => {
  beforeEach(() => {
    createAgentGroup({
      id: 'qa_agent',
      name: 'QA',
      folder: 'qa_agent',
      created_at: now(),
    });
    createLogicalChannel({
      id: 'soul',
      name: 'Soul',
      kind: 'front',
      agent_group_id: 'ag-1',
      created_at: now(),
    });
    createLogicalChannel({
      id: 'qa',
      name: 'QA',
      kind: 'front',
      agent_group_id: 'qa_agent',
      created_at: now(),
    });
    createLogicalChannelBinding({
      id: 'lcb-existing-topic',
      logical_channel_id: 'soul',
      channel_type: 'telegram',
      platform_id: 'chat-logical',
      thread_id: 'thread-1',
      role: 'primary',
      created_at: now(),
    });
  });

  it('offers existing logical channels when a migrated Telegram endpoint sees an unbound topic', async () => {
    const { routeInbound } = await import('../../core/router.js');
    const { wakeContainer } = await import('../../core/container/container-runner.js');
    (wakeContainer as unknown as ReturnType<typeof vi.fn>).mockClear();

    await routeInbound(groupMentionInThread('chat-logical', 'thread-33', '@bot bind me'));
    await new Promise((r) => setTimeout(r, 10));

    expect(wakeContainer).not.toHaveBeenCalled();
    expect(deliverMock).toHaveBeenCalledTimes(1);

    const [channel, platformId, thread, kind, content] = deliverMock.mock.calls[0];
    expect(channel).toBe('telegram');
    expect(platformId).toBe('dm-owner');
    expect(thread).toBeNull();
    expect(kind).toBe('chat-sdk');
    const payload = JSON.parse(content as string);
    expect(payload.type).toBe('ask_question');
    expect(payload.title).toContain('Logical channel');
    for (const option of payload.options) {
      const callbackData = `chat:${JSON.stringify({
        a: `ncq:${payload.questionId}:${option.value}`,
        v: option.value,
      })}`;
      expect(Buffer.byteLength(callbackData, 'utf8')).toBeLessThanOrEqual(64);
    }
    expect(payload.options).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: 'QA', value: expect.stringMatching(/^[0-9]+$/) })]),
    );
    expect(payload.options).toEqual(expect.not.arrayContaining([expect.objectContaining({ label: 'Soul' })]));

    const { getDb } = await import('../../shared/db/connection.js');
    const { getAskQuestionRender } = await import('../../shared/db/sessions.js');
    const render = getAskQuestionRender(payload.questionId);
    expect(render).toMatchObject({
      title: 'Logical channel binding needed',
      options: expect.arrayContaining([expect.objectContaining({ label: 'QA', selectedLabel: 'Bound to QA' })]),
    });

    const pending = getDb().prepare('SELECT * FROM pending_logical_channel_bindings').all() as Array<{
      channel_type: string;
      platform_id: string;
      thread_id: string | null;
    }>;
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      channel_type: 'telegram',
      platform_id: 'chat-logical',
      thread_id: 'thread-33',
    });
  });

  it('does not offer logical channels already bound to another Telegram topic in the same supergroup', async () => {
    createLogicalChannelBinding({
      id: 'lcb-qa-existing-topic',
      logical_channel_id: 'qa',
      channel_type: 'telegram',
      platform_id: 'chat-logical',
      thread_id: 'thread-qa',
      role: 'primary',
      created_at: now(),
    });

    const { routeInbound } = await import('../../core/router.js');
    await routeInbound(groupMentionInThread('chat-logical', 'thread-33', '@bot bind me'));
    await new Promise((r) => setTimeout(r, 10));

    const payload = JSON.parse(deliverMock.mock.calls[0][4] as string);
    expect(payload.options).toEqual(expect.not.arrayContaining([expect.objectContaining({ label: 'QA' })]));
    expect(payload.options).toEqual(expect.not.arrayContaining([expect.objectContaining({ label: 'Soul' })]));
    expect(payload.options).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'Not now' })]));
  });

  it('offers no template options when no enabled extension provides topic templates, and closes a stale template click', async () => {
    const { topicTemplates } = await import('./templates.js');
    const { builtInHostRegistrations } = await import('../../core/extension-runtime/built-in-registrations.js');
    expect(builtInHostRegistrations.disabled).toEqual([]);
    const previous = topicTemplates.get();
    const create = vi.fn();
    topicTemplates.set(() => null);
    createLogicalChannelBinding({
      id: 'lcb-telegram-existing-topic-for-no-templates',
      logical_channel_id: 'soul',
      channel_type: 'telegram',
      platform_id: 'telegram:-1000000000001',
      thread_id: 'telegram:-1000000000001:1',
      role: 'primary',
      created_at: now(),
    });
    try {
      const { routeInbound } = await import('../../core/router.js');
      const responseChain = await builtInResponseHandlerChain();
      await routeInbound(
        groupMentionInThread('telegram:-1000000000001', 'telegram:-1000000000001:388', '@bot start qa', {
          topicName: 'The Design of Everyday Things',
        }),
      );
      await new Promise((r) => setTimeout(r, 10));
      const payload = JSON.parse(deliverMock.mock.calls[0][4] as string);
      expect(payload.options.map((option: { label: string }) => option.label)).toEqual(['Not now']);

      const { getDb } = await import('../../shared/db/connection.js');
      const pending = getDb().prepare('SELECT id FROM pending_logical_channel_bindings').get() as { id: string };
      getDb()
        .prepare('UPDATE pending_logical_channel_bindings SET options_json = ? WHERE id = ?')
        .run(JSON.stringify({ qb: 'template:book', r: 'action:cancel' }), pending.id);
      for (const { handle: handler } of responseChain) {
        const claimed = await handler({
          questionId: pending.id,
          value: 'qb',
          userId: 'owner',
          channelType: 'telegram',
          platformId: 'dm-owner',
          threadId: null,
        });
        if (claimed !== 'unclaimed') break;
      }
      expect(create).not.toHaveBeenCalled();
      expect(getDb().prepare('SELECT COUNT(*) AS c FROM pending_logical_channel_bindings').get()).toEqual({ c: 0 });
      expect(
        getDb().prepare('SELECT id FROM agent_groups WHERE id = ?').get('qa_book_the_design_of_everyday_things'),
      ).toBeUndefined();
    } finally {
      topicTemplates.set(() => previous);
    }
  });

  it('offers Telegram topic template creation options without requiring a host shell command', async () => {
    createLogicalChannelBinding({
      id: 'lcb-telegram-existing-topic-for-template-picker',
      logical_channel_id: 'soul',
      channel_type: 'telegram',
      platform_id: 'telegram:-1000000000001',
      thread_id: 'telegram:-1000000000001:1',
      role: 'primary',
      created_at: now(),
    });
    const { routeInbound } = await import('../../core/router.js');

    await routeInbound(
      groupMentionInThread('telegram:-1000000000001', 'telegram:-1000000000001:388', '@bot start qa', {
        topicName: 'The Design of Everyday Things',
      }),
    );
    await new Promise((r) => setTimeout(r, 10));

    const payload = JSON.parse(deliverMock.mock.calls[0][4] as string);
    expect(payload.question).not.toContain('pnpm qa-template');
    expect(payload.options.map((option: { label: string }) => option.label)).toEqual([
      'Book / reading',
      'General QA',
      'Course / learning',
      'Not now',
    ]);

    const { getAskQuestionRender } = await import('../../shared/db/sessions.js');
    const render = getAskQuestionRender(payload.questionId);
    expect(render).toMatchObject({
      title: 'Choose topic type',
      options: expect.arrayContaining([
        expect.objectContaining({ label: 'Book / reading', selectedLabel: 'Book / reading QA bound' }),
        expect.objectContaining({ label: 'General QA', selectedLabel: 'General QA bound' }),
        expect.objectContaining({ label: 'Course / learning', selectedLabel: 'Course / learning bound' }),
        expect.objectContaining({ label: 'Not now', selectedLabel: 'Not bound' }),
      ]),
    });
    expect(JSON.stringify(render)).not.toContain('Bound to template:');
  });

  it('opens /topic management for an owner and rebinds without replaying the command', async () => {
    const { createQaTemplateInstance } = await import('../qa-template/create.js');
    createQaTemplateInstance({
      kind: 'generic',
      thread: 'telegram:-1000000000001:388',
      name: 'The Design of Everyday Things',
    });

    const { routeInbound } = await import('../../core/router.js');
    const responseChain = await builtInResponseHandlerChain();
    const { wakeContainer } = await import('../../core/container/container-runner.js');
    (wakeContainer as unknown as ReturnType<typeof vi.fn>).mockClear();
    deliverMock.mockClear();

    await routeInbound(
      groupMentionInThread('telegram:-1000000000001', 'telegram:-1000000000001:388', '/topic', {
        senderId: 'owner',
        senderName: 'Owner',
        topicName: 'The Design of Everyday Things',
      }),
    );

    expect(wakeContainer).not.toHaveBeenCalled();
    expect(deliverMock).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(deliverMock.mock.calls[0][4] as string);
    expect(payload.title).toBe('Manage topic type');
    expect(payload.options.map((option: { label: string }) => option.label)).toEqual([
      'Book / reading',
      'General QA',
      'Course / learning',
      'Unbind topic',
      'Cancel',
    ]);

    const { getDb } = await import('../../shared/db/connection.js');
    const pending = getDb().prepare('SELECT id, options_json FROM pending_logical_channel_bindings').get() as {
      id: string;
      options_json: string;
    };
    const optionByAction = Object.fromEntries(
      Object.entries(JSON.parse(pending.options_json) as Record<string, string>).map(([value, action]) => [
        action,
        value,
      ]),
    );
    expect(optionByAction['rebind:course']).toBeDefined();
    for (const { handle: handler } of responseChain) {
      const claimed = await handler({
        questionId: pending.id,
        value: optionByAction['rebind:book'],
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed !== 'unclaimed') break;
    }

    const binding = getDb()
      .prepare(
        `SELECT id, logical_channel_id
           FROM logical_channel_bindings
          WHERE channel_type = ? AND platform_id = ? AND thread_id = ?`,
      )
      .get('telegram', 'telegram:-1000000000001', 'telegram:-1000000000001:388') as {
      id: string;
      logical_channel_id: string;
    };
    expect(binding).toEqual({
      id: 'lcb-qa_generic_the_design_of_everyday_things-388',
      logical_channel_id: 'qa_book_the_design_of_everyday_things',
    });
    expect(
      getDb().prepare('SELECT id FROM agent_groups WHERE id = ?').get('qa_generic_the_design_of_everyday_things'),
    ).toBeDefined();
    expect(getDb().prepare('SELECT COUNT(*) AS c FROM pending_logical_channel_bindings').get()).toEqual({ c: 0 });
    expect(wakeContainer).not.toHaveBeenCalled();
  });

  it('allows /topic management to unbind only the current endpoint', async () => {
    const { createQaTemplateInstance } = await import('../qa-template/create.js');
    createQaTemplateInstance({
      kind: 'generic',
      thread: 'telegram:-1000000000001:388',
      name: 'Temporary Topic',
    });
    const { routeInbound } = await import('../../core/router.js');
    const responseChain = await builtInResponseHandlerChain();

    await routeInbound(
      groupMentionInThread('telegram:-1000000000001', 'telegram:-1000000000001:388', '/topic', {
        senderId: 'owner',
        senderName: 'Owner',
        topicName: 'Temporary Topic',
      }),
    );

    const { getDb } = await import('../../shared/db/connection.js');
    const pending = getDb().prepare('SELECT id, options_json FROM pending_logical_channel_bindings').get() as {
      id: string;
      options_json: string;
    };
    const optionByAction = Object.fromEntries(
      Object.entries(JSON.parse(pending.options_json) as Record<string, string>).map(([value, action]) => [
        action,
        value,
      ]),
    );
    for (const { handle: handler } of responseChain) {
      const claimed = await handler({
        questionId: pending.id,
        value: optionByAction['action:unbind'],
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed !== 'unclaimed') break;
    }

    expect(
      getDb()
        .prepare(
          `SELECT id FROM logical_channel_bindings
            WHERE channel_type = ? AND platform_id = ? AND thread_id = ?`,
        )
        .get('telegram', 'telegram:-1000000000001', 'telegram:-1000000000001:388'),
    ).toBeUndefined();
    expect(getDb().prepare('SELECT id FROM agent_groups WHERE id = ?').get('qa_generic_temporary_topic')).toBeDefined();
  });

  it('creates and binds a reading QA template instance from the Telegram binding card', async () => {
    createLogicalChannelBinding({
      id: 'lcb-telegram-existing-topic-for-template-create',
      logical_channel_id: 'soul',
      channel_type: 'telegram',
      platform_id: 'telegram:-1000000000001',
      thread_id: 'telegram:-1000000000001:1',
      role: 'primary',
      created_at: now(),
    });
    const { routeInbound } = await import('../../core/router.js');
    const responseChain = await builtInResponseHandlerChain();
    const { wakeContainer } = await import('../../core/container/container-runner.js');
    (wakeContainer as unknown as ReturnType<typeof vi.fn>).mockClear();

    await routeInbound(
      groupMentionInThread('telegram:-1000000000001', 'telegram:-1000000000001:388', '@bot start qa', {
        topicName: 'The Design of Everyday Things',
      }),
    );
    await new Promise((r) => setTimeout(r, 10));

    const { getDb } = await import('../../shared/db/connection.js');
    const pending = getDb().prepare('SELECT id, options_json FROM pending_logical_channel_bindings').get() as {
      id: string;
      options_json: string;
    };
    const optionByAction = Object.fromEntries(
      Object.entries(JSON.parse(pending.options_json) as Record<string, string>).map(([value, action]) => [
        action,
        value,
      ]),
    );

    for (const { handle: handler } of responseChain) {
      const claimed = await handler({
        questionId: pending.id,
        value: optionByAction['template:book'],
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed !== 'unclaimed') break;
    }

    const binding = getDb()
      .prepare(
        `SELECT logical_channel_id
           FROM logical_channel_bindings
          WHERE channel_type = ? AND platform_id = ? AND thread_id = ?`,
      )
      .get('telegram', 'telegram:-1000000000001', 'telegram:-1000000000001:388') as {
      logical_channel_id: string;
    };
    expect(binding.logical_channel_id).toBe('qa_book_the_design_of_everyday_things');

    const group = getDb()
      .prepare('SELECT name, folder FROM agent_groups WHERE id = ?')
      .get('qa_book_the_design_of_everyday_things');
    expect(group).toEqual({
      name: 'QA Book: The Design of Everyday Things',
      folder: 'qa_book_the_design_of_everyday_things',
    });
    expect(wakeContainer).toHaveBeenCalledTimes(1);
  });

  it('creates and binds a runtime-planned course from the Telegram binding card', async () => {
    createLogicalChannelBinding({
      id: 'lcb-telegram-existing-topic-for-course-template',
      logical_channel_id: 'soul',
      channel_type: 'telegram',
      platform_id: 'telegram:-1000000000001',
      thread_id: 'telegram:-1000000000001:1',
      role: 'primary',
      created_at: now(),
    });
    const { routeInbound } = await import('../../core/router.js');
    const responseChain = await builtInResponseHandlerChain();
    const { wakeContainer } = await import('../../core/container/container-runner.js');
    (wakeContainer as unknown as ReturnType<typeof vi.fn>).mockClear();

    await routeInbound(
      groupMentionInThread('telegram:-1000000000001', 'telegram:-1000000000001:389', '@bot start course', {
        topicName: 'Systems Thinking',
      }),
    );
    await new Promise((r) => setTimeout(r, 10));

    const { getDb } = await import('../../shared/db/connection.js');
    const pending = getDb().prepare('SELECT id, options_json FROM pending_logical_channel_bindings').get() as {
      id: string;
      options_json: string;
    };
    const optionByAction = Object.fromEntries(
      Object.entries(JSON.parse(pending.options_json) as Record<string, string>).map(([value, action]) => [
        action,
        value,
      ]),
    );
    expect(optionByAction['template:course']).toBe('qc');

    for (const { handle: handler } of responseChain) {
      const claimed = await handler({
        questionId: pending.id,
        value: optionByAction['template:course'],
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed !== 'unclaimed') break;
    }

    const binding = getDb()
      .prepare(
        `SELECT logical_channel_id
           FROM logical_channel_bindings
          WHERE channel_type = ? AND platform_id = ? AND thread_id = ?`,
      )
      .get('telegram', 'telegram:-1000000000001', 'telegram:-1000000000001:389') as {
      logical_channel_id: string;
    };
    expect(binding.logical_channel_id).toBe('course_systems_thinking');
    expect(
      getDb().prepare('SELECT name, folder FROM agent_groups WHERE id = ?').get('course_systems_thinking'),
    ).toEqual({
      name: 'Course: Systems Thinking',
      folder: 'course_systems_thinking',
    });
    expect(fs.existsSync(path.join(TEST_DIR, 'groups', 'course_systems_thinking', 'learning-domain.json'))).toBe(true);
    expect(wakeContainer).toHaveBeenCalledTimes(1);
  });

  it('binds the selected logical channel, admits the triggering sender, and replays without legacy wiring', async () => {
    const { routeInbound } = await import('../../core/router.js');
    const responseChain = await builtInResponseHandlerChain();
    const { wakeContainer } = await import('../../core/container/container-runner.js');
    (wakeContainer as unknown as ReturnType<typeof vi.fn>).mockClear();

    await routeInbound(groupMentionInThread('chat-logical', 'thread-33', '@bot bind qa'));
    await new Promise((r) => setTimeout(r, 10));

    const { getDb } = await import('../../shared/db/connection.js');
    const pending = getDb().prepare('SELECT id, options_json FROM pending_logical_channel_bindings').get() as {
      id: string;
      options_json: string;
    };
    expect(pending).toBeDefined();
    const optionByLogicalChannel = Object.fromEntries(
      Object.entries(JSON.parse(pending.options_json) as Record<string, string>).map(([value, logicalChannelId]) => [
        logicalChannelId,
        value,
      ]),
    );

    for (const { handle: handler } of responseChain) {
      const claimed = await handler({
        questionId: pending.id,
        value: optionByLogicalChannel.qa,
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed !== 'unclaimed') break;
    }

    const binding = getDb()
      .prepare(
        `SELECT logical_channel_id
           FROM logical_channel_bindings
          WHERE channel_type = ? AND platform_id = ? AND thread_id = ?`,
      )
      .get('telegram', 'chat-logical', 'thread-33') as { logical_channel_id: string };
    expect(binding.logical_channel_id).toBe('qa');

    const legacyWirings = (
      getDb()
        .prepare(
          `SELECT COUNT(*) AS c
             FROM messaging_group_agents mga
             JOIN messaging_groups mg ON mg.id = mga.messaging_group_id
            WHERE mg.platform_id = ?`,
        )
        .get('chat-logical') as { c: number }
    ).c;
    expect(legacyWirings).toBe(0);

    const member = getDb()
      .prepare('SELECT 1 AS x FROM agent_group_members WHERE user_id = ? AND agent_group_id = ?')
      .get('telegram:caller', 'qa_agent');
    expect(member).toBeDefined();

    const stillPending = (
      getDb().prepare('SELECT COUNT(*) AS c FROM pending_logical_channel_bindings').get() as { c: number }
    ).c;
    expect(stillPending).toBe(0);
    expect(wakeContainer).toHaveBeenCalledTimes(1);
  });

  it('rejects stale clicks that would bind one logical channel to two Telegram topics in the same supergroup', async () => {
    const { routeInbound } = await import('../../core/router.js');
    const responseChain = await builtInResponseHandlerChain();

    await routeInbound(groupMentionInThread('chat-logical', 'thread-33', '@bot bind qa'));
    await new Promise((r) => setTimeout(r, 10));

    const { getDb } = await import('../../shared/db/connection.js');
    const pending = getDb().prepare('SELECT id, options_json FROM pending_logical_channel_bindings').get() as {
      id: string;
      options_json: string;
    };
    const optionByLogicalChannel = Object.fromEntries(
      Object.entries(JSON.parse(pending.options_json) as Record<string, string>).map(([value, logicalChannelId]) => [
        logicalChannelId,
        value,
      ]),
    );

    createLogicalChannelBinding({
      id: 'lcb-qa-race-topic',
      logical_channel_id: 'qa',
      channel_type: 'telegram',
      platform_id: 'chat-logical',
      thread_id: 'thread-race',
      role: 'primary',
      created_at: now(),
    });

    for (const { handle: handler } of responseChain) {
      const claimed = await handler({
        questionId: pending.id,
        value: optionByLogicalChannel.qa,
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed !== 'unclaimed') break;
    }

    const binding = getDb()
      .prepare(
        `SELECT logical_channel_id
           FROM logical_channel_bindings
          WHERE channel_type = ? AND platform_id = ? AND thread_id = ?`,
      )
      .get('telegram', 'chat-logical', 'thread-33');
    expect(binding).toBeUndefined();
    expect(getDb().prepare('SELECT COUNT(*) AS c FROM pending_logical_channel_bindings').get()).toEqual({ c: 0 });
  });
});

describe('no-owner / no-agent failure modes', () => {
  it('no owner → no card, no pending row (fresh-install bootstrap path)', async () => {
    const { getDb } = await import('../../shared/db/connection.js');
    getDb().prepare('DELETE FROM user_roles').run();

    const { routeInbound } = await import('../../core/router.js');
    await routeInbound(groupMention('chat-noowner'));
    await new Promise((r) => setTimeout(r, 10));

    expect(deliverMock).not.toHaveBeenCalled();
    const count = (getDb().prepare('SELECT COUNT(*) AS c FROM pending_channel_approvals').get() as { c: number }).c;
    expect(count).toBe(0);
  });

  it('no agent groups → no card, no pending row', async () => {
    const { getDb } = await import('../../shared/db/connection.js');
    getDb().prepare('DELETE FROM user_roles').run();
    getDb().prepare('DELETE FROM agent_groups').run();

    const { routeInbound } = await import('../../core/router.js');
    await routeInbound(groupMention('chat-noagent'));
    await new Promise((r) => setTimeout(r, 10));

    expect(deliverMock).not.toHaveBeenCalled();
    const count = (getDb().prepare('SELECT COUNT(*) AS c FROM pending_channel_approvals').get() as { c: number }).c;
    expect(count).toBe(0);
  });
});
