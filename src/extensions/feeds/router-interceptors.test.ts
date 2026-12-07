import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { BeforeWakeContext } from '../../shared/contracts/host-hooks.js';
import type { InboundInterceptorContext } from '../../shared/contracts/router-extension.js';
import type { AgentGroup, Session } from '../../shared/types.js';

const mocks = vi.hoisted(() => ({
  peers: new Set(['email', 'feedback']),
  block: vi.fn(),
  binding: vi.fn(),
  session: vi.fn(),
  feedDb: { name: 'feed-db' },
  undo: vi.fn(),
  writeOutbound: vi.fn(),
}));

vi.mock('./briefing-lookup.js', () => ({ feedChatBriefingBlock: mocks.block }));
vi.mock('./db.js', () => ({ getFeedDb: () => mocks.feedDb }));
vi.mock('./delivery-bridge.js', () => ({ FEED_LOGICAL_CHANNEL_ID: 'feed' }));
vi.mock('../../shared/db/logical-channels.js', () => ({ getPrimaryLogicalChannelBinding: mocks.binding }));
vi.mock('../../shared/db/sessions.js', () => ({ getSession: mocks.session }));
vi.mock('../feedback/undo.js', () => ({ undoMostRecentAutoRule: mocks.undo }));
vi.mock('../../core/session/session-manager.js', () => ({ writeOutboundDirect: mocks.writeOutbound }));
vi.mock('./host-context.js', () => ({
  feedsPeerEnabled: (id: string) => mocks.peers.has(id),
  feedsHost: { get: () => ({ install: { curationRulesPath: () => '/tmp/curation_rules.md' } }) },
}));

const { feedBriefingContextHook, feedsRouterExtensionContribution } = await import('./router-interceptors.js');

const target = {
  messageId: 'm-1',
  kind: 'chat',
  recurrence: null,
  content: JSON.stringify({ text: 'what did the second item say' }),
  route: { platformId: 'telegram:-100', channelType: 'telegram', threadId: 'telegram:-100:337' },
  turnText: () => 'what did the second item say',
};

function prepare(agentGroupId: string, session: Partial<Session>) {
  mocks.session.mockReturnValue({ id: 's', agent_group_id: agentGroupId, logical_channel_id: null, ...session });
  return feedBriefingContextHook.handle([], {
    agentGroupId,
    sessionId: 's',
    reason: 'inbound',
    messageIds: ['m-1'],
    target,
    claimTurnId: () => null,
  } satisfies BeforeWakeContext);
}

describe('feeds briefing-context before_wake hook', () => {
  beforeEach(() => {
    mocks.block.mockReset();
    mocks.block.mockReturnValue('<feed_briefing_context/>');
    mocks.binding.mockReset();
    mocks.binding.mockReturnValue({ platform_id: 'telegram:-100', thread_id: 'telegram:-100:337' });
  });

  it('passes the target row, the feed topic and whether this is the feed channel session, and returns the block', () => {
    expect(prepare('feed_intel', { logical_channel_id: 'feed' })).toEqual([
      { label: 'feed-briefing-context', text: '<feed_briefing_context/>' },
    ]);
    prepare('feed_intel', { logical_channel_id: null });

    expect(mocks.binding).toHaveBeenCalledWith('feed');
    expect(mocks.block.mock.calls.map((call) => [call[0], call[1].id, call[2]])).toEqual([
      [
        mocks.feedDb,
        'm-1',
        { isFeedChannelSession: true, feedTopic: { platformId: 'telegram:-100', threadId: 'telegram:-100:337' } },
      ],
      [
        mocks.feedDb,
        'm-1',
        { isFeedChannelSession: false, feedTopic: { platformId: 'telegram:-100', threadId: 'telegram:-100:337' } },
      ],
    ]);
  });

  it('passes no feed topic when the feed channel has no binding, and adds nothing when no briefing applies', () => {
    mocks.binding.mockReturnValue(undefined);
    mocks.block.mockReturnValue(null);
    expect(prepare('feed_intel', { logical_channel_id: 'feed' })).toBeUndefined();
    expect(mocks.block.mock.calls[0][2]).toEqual({ isFeedChannelSession: true, feedTopic: null });
  });

  it('ignores other agent groups', () => {
    expect(prepare('qa2_agent', { logical_channel_id: 'feed' })).toBeUndefined();
    expect(mocks.block).not.toHaveBeenCalled();
  });
});

describe('feeds digest-reply interceptor: undo', () => {
  const intercept = feedsRouterExtensionContribution.interceptors![0]!.intercept;

  function undoReply(): InboundInterceptorContext {
    return {
      branch: 'reply-target',
      session: { id: 'sess-feed', agent_group_id: 'feed_intel' } as Session,
      agentGroup: { id: 'feed_intel' } as AgentGroup,
      event: {
        channelType: 'telegram',
        platformId: 'telegram:-100',
        threadId: null,
        message: { id: 'in-1', kind: 'chat', content: JSON.stringify({ text: '撤销' }), timestamp: 'now' },
      },
      text: '撤销',
      userId: 'telegram:1',
      quotedPlatformMessageId: null,
      deliveryAddress: { platformId: 'telegram:-100', channelType: 'telegram', threadId: null },
    };
  }

  beforeEach(() => {
    mocks.undo.mockReset().mockResolvedValue({ undone_rule_ids: ['r1'], message: 'undone r1' });
    mocks.writeOutbound.mockReset();
  });

  it('claims the reply and confirms the undo', async () => {
    await expect(intercept(undoReply())).resolves.toEqual({ handled: true });
    expect(mocks.undo).toHaveBeenCalledTimes(1);
    expect(mocks.writeOutbound).toHaveBeenCalledTimes(1);
  });

  it('still claims the reply when the confirmation write throws, so the undo runs once and the agent never sees it', async () => {
    mocks.writeOutbound.mockImplementation(() => {
      throw new Error('outbound.db locked');
    });

    await expect(intercept(undoReply())).resolves.toEqual({ handled: true });
    expect(mocks.undo).toHaveBeenCalledTimes(1);
  });
  it('passes an undo reply through without undoing when the feedback extension is disabled', async () => {
    mocks.peers.delete('feedback');
    try {
      const result = await intercept(undoReply());
      expect(result).not.toEqual({ handled: true });
      expect(mocks.undo).not.toHaveBeenCalled();
    } finally {
      mocks.peers.add('feedback');
    }
  });
});
