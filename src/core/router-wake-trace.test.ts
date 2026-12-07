import { describe, it, expect, beforeEach, vi } from 'vitest';

import type { InboundEvent } from '../shared/channels/adapter.js';
import type { Session } from '../shared/types.js';

const mocks = vi.hoisted(() => ({
  requestWake: vi.fn(),
  startTyping: vi.fn(),
  stopTyping: vi.fn(),
  getSession: vi.fn(),
}));

vi.mock('./typing/typing-refresh.js', () => ({
  startTypingRefresh: mocks.startTyping,
  stopTypingRefresh: mocks.stopTyping,
}));
vi.mock('./container/request-wake.js', () => ({ requestWake: mocks.requestWake }));
vi.mock('./container/container-runner.js', () => ({
  wakeContainer: vi.fn(),
  killContainer: vi.fn(),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
}));
vi.mock('../shared/channels/channel-registry.js', () => ({ getChannelAdapter: vi.fn() }));
vi.mock('../shared/config.js', async () => {
  const actual = await vi.importActual<typeof import('../shared/config.js')>('../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-wake-trace', GROUPS_DIR: '/tmp/nanoclaw-wake-trace/groups' };
});
vi.mock('../shared/db/sessions.js', async () => {
  const actual = await vi.importActual<typeof import('../shared/db/sessions.js')>('../shared/db/sessions.js');
  return { ...actual, getSession: mocks.getSession };
});

import { installRouterExtensions, wakeWithTrace } from './router.js';

const event = {
  channelType: 'telegram',
  platformId: 'telegram:1',
  threadId: null,
  message: { kind: 'chat', content: JSON.stringify({ text: 'hi' }) },
} as unknown as InboundEvent;

function sessionWith(agentGroupId: string): Session {
  return { id: 's1', agent_group_id: agentGroupId } as unknown as Session;
}

beforeEach(() => {
  vi.clearAllMocks();
  installRouterExtensions({ interceptors: [] });
});

describe('wakeWithTrace', () => {
  it.each([
    [false, [['s1']]],
    [true, []],
  ])('when the wake returns %s, stops the typing indicator with %j', async (woke, stopCalls) => {
    mocks.getSession.mockReturnValue(sessionWith('other_agent'));
    mocks.requestWake.mockResolvedValue(woke);

    await wakeWithTrace(sessionWith('other_agent'), event, { messageId: 'm', turnText: () => 'q' }, 'test');

    expect(mocks.startTyping).toHaveBeenCalledTimes(1);
    expect(mocks.stopTyping.mock.calls).toEqual(stopCalls);
  });

  it('wakes the fresh session through the wake layer for the row it wrote, without reading the turn text itself', async () => {
    const fresh = sessionWith('feed_intel');
    mocks.getSession.mockReturnValue(fresh);
    mocks.requestWake.mockResolvedValue(true);
    const turnText = vi.fn(() => 'q');

    await wakeWithTrace(sessionWith('feed_intel'), event, { messageId: 'm', turnText }, 'test');

    expect(mocks.requestWake).toHaveBeenCalledWith(fresh, 'inbound', { messageId: 'm', turnText });
    expect(turnText).not.toHaveBeenCalled();
  });

  it('stops the typing indicator and keeps the row pending when the wake request throws', async () => {
    mocks.getSession.mockReturnValue(sessionWith('feed_intel'));
    mocks.requestWake.mockRejectedValue(new Error('database busy'));

    await wakeWithTrace(sessionWith('feed_intel'), event, { messageId: 'm', turnText: () => 'q' }, 'test');

    expect(mocks.stopTyping).toHaveBeenCalledWith('s1');
  });

  it('does nothing destructive when the session vanished before wake', async () => {
    mocks.getSession.mockReturnValue(undefined);

    await wakeWithTrace(sessionWith('chronicle_agent'), event, { messageId: 'm', turnText: () => 'q' }, 'test');

    expect(mocks.requestWake).not.toHaveBeenCalled();
    expect(mocks.stopTyping).not.toHaveBeenCalled();
  });
});
