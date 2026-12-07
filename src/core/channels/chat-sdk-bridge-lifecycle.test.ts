import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Adapter } from 'chat';

const chatMocks = vi.hoisted(() => ({
  initialize: vi.fn().mockResolvedValue(undefined),
  shutdown: vi.fn().mockResolvedValue(undefined),
  actionHandler: undefined as ((event: unknown) => Promise<void>) | undefined,
  directMessageHandler: undefined as ((thread: unknown, message: unknown) => Promise<void>) | undefined,
}));

vi.mock('chat', () => ({
  Chat: class FakeChat {
    webhooks = {};
    onSubscribedMessage() {}
    onNewMention() {}
    onDirectMessage(handler: (thread: unknown, message: unknown) => Promise<void>) {
      chatMocks.directMessageHandler = handler;
    }
    onNewMessage() {}
    onSlashCommand() {}
    onAction(handler: (event: unknown) => Promise<void>) {
      chatMocks.actionHandler = handler;
    }
    initialize = chatMocks.initialize;
    shutdown = chatMocks.shutdown;
  },
  Card: (value: unknown) => value,
  CardText: (value: unknown) => value,
  Actions: (value: unknown) => value,
  Button: (value: unknown) => value,
}));

vi.mock('../../shared/state-sqlite.js', () => ({
  SqliteStateAdapter: class FakeState {
    subscribe = vi.fn().mockResolvedValue(undefined);
  },
}));

vi.mock('../../shared/db/sessions.js', () => ({
  getAskQuestionRender: vi.fn(() => undefined),
}));

vi.mock('../../shared/host-ops/webhook-server.js', () => ({
  registerWebhookAdapter: vi.fn(),
  unregisterWebhookRoute: vi.fn(),
}));

import { createChatSdkBridge, handleForwardedEvent } from './chat-sdk-bridge.js';

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  chatMocks.initialize.mockReset().mockResolvedValue(undefined);
  chatMocks.shutdown.mockReset().mockResolvedValue(undefined);
  chatMocks.actionHandler = undefined;
  chatMocks.directMessageHandler = undefined;
});

describe('Chat SDK bridge two-phase lifecycle', () => {
  it('does not acknowledge a forwarded Discord action unless persistence explicitly allows it', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const adapter = {
      name: 'discord-forwarded-action-test',
      handleWebhook: vi.fn(),
      handleForwardedGatewayEvent: vi.fn(),
    } as unknown as Adapter;
    const body = JSON.stringify({
      type: 'GATEWAY_INTERACTION_CREATE',
      data: {
        type: 3,
        id: 'interaction-1',
        token: 'interaction-token',
        data: { custom_id: 'ncq:question-1:selected' },
        member: { user: { id: 'user-1' } },
        message: { embeds: [{ title: 'Question', description: 'Choose' }] },
      },
    });
    const baseSetup = {
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
    };

    await expect(
      handleForwardedEvent(
        body,
        adapter,
        { ...baseSetup, onAction: () => Promise.reject(new Error('database write failed')) },
        'bot-token',
      ),
    ).rejects.toThrow('database write failed');
    await handleForwardedEvent(body, adapter, { ...baseSetup, onAction: () => 'claimed-without-ack' }, 'bot-token');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('writes a minimal receipt before waiting for attachment bytes', async () => {
    let releaseAttachment!: () => void;
    const attachmentBlocked = new Promise<Buffer>((resolve) => {
      releaseAttachment = () => resolve(Buffer.from('image'));
    });
    const onInboundObserved = vi.fn();
    const onInbound = vi.fn();
    const adapter = {
      name: 'receipt-test',
      userName: 'NanoClaw',
      postMessage: vi.fn(),
      editMessage: vi.fn(),
      addReaction: vi.fn(),
      startTyping: vi.fn(),
      channelIdFromThreadId: (id: string) => id,
      handleWebhook: vi.fn(),
    } as unknown as Adapter;
    const bridge = createChatSdkBridge({ adapter, supportsThreads: false });
    await bridge.setup({
      onInboundObserved,
      onInbound,
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
      trackWork: (work) => work,
    });

    const handling = chatMocks.directMessageHandler?.(
      { id: 'receipt-thread' },
      {
        id: 'receipt-message',
        metadata: { dateSent: new Date('2026-08-07T00:00:00.000Z') },
        author: { userId: 'user-1' },
        attachments: [{ type: 'image', mimeType: 'image/png', fetchData: () => attachmentBlocked }],
        toJSON: () => ({ id: 'receipt-message', text: 'photo', author: { userId: 'user-1' } }),
      },
    );

    expect(onInboundObserved).toHaveBeenCalledOnce();
    expect(onInboundObserved.mock.calls[0]?.[2]).toMatchObject({
      id: 'receipt-message',
      content: {
        text: 'photo',
        attachments: [expect.objectContaining({ status: 'pending', mimeType: 'image/png' })],
      },
    });
    expect(onInbound).not.toHaveBeenCalled();

    releaseAttachment();
    await handling;
    expect(onInbound).toHaveBeenCalledOnce();
    await bridge.teardown();
  });

  it('journals a callback that crosses shutdown but does not start new routing', async () => {
    const onInboundObserved = vi.fn();
    const onInbound = vi.fn();
    const adapter = {
      name: 'shutdown-crossing-receipt-test',
      userName: 'NanoClaw',
      postMessage: vi.fn(),
      editMessage: vi.fn(),
      addReaction: vi.fn(),
      startTyping: vi.fn(),
      channelIdFromThreadId: (id: string) => id,
      handleWebhook: vi.fn(),
    } as unknown as Adapter;
    const bridge = createChatSdkBridge({ adapter, supportsThreads: false });
    await bridge.setup({
      onInboundObserved,
      onInbound,
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    });

    await bridge.stopAccepting?.();
    await chatMocks.directMessageHandler?.(
      { id: 'late-thread' },
      {
        id: 'late-message',
        metadata: { dateSent: new Date('2026-08-07T00:00:00.000Z') },
        author: { userId: 'user-1' },
        attachments: [],
        toJSON: () => ({ id: 'late-message', text: 'arrived during stop', author: { userId: 'user-1' } }),
      },
    );

    expect(onInboundObserved).toHaveBeenCalledOnce();
    expect(onInboundObserved.mock.calls[0]?.[2]).toMatchObject({
      id: 'late-message',
      content: { text: 'arrived during stop' },
    });
    expect(onInbound).not.toHaveBeenCalled();
    await bridge.teardown();
  });

  it('persists an ask-question answer before attempting the platform card edit', async () => {
    let releaseAction!: () => void;
    const actionBlocked = new Promise<'acknowledge'>((resolve) => {
      releaseAction = () => resolve('acknowledge');
    });
    const onAction = vi.fn(() => actionBlocked);
    const editMessage = vi.fn().mockResolvedValue(undefined);
    const adapter = {
      name: 'answer-order-test',
      userName: 'NanoClaw',
      postMessage: vi.fn(),
      editMessage,
      addReaction: vi.fn(),
      startTyping: vi.fn(),
      channelIdFromThreadId: (id: string) => id,
      handleWebhook: vi.fn(),
    } as unknown as Adapter;
    const bridge = createChatSdkBridge({ adapter, supportsThreads: false });
    await bridge.setup({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction,
      trackWork: (work) => work,
    });

    const handling = chatMocks.actionHandler?.({
      actionId: 'ncq:question-1:selected',
      value: 'selected',
      user: { userId: 'user-1' },
      threadId: 'thread-1',
      messageId: 'message-1',
    });
    await Promise.resolve();
    expect(onAction).toHaveBeenCalledOnce();
    expect(editMessage).not.toHaveBeenCalled();

    releaseAction();
    await handling;
    expect(editMessage).toHaveBeenCalledOnce();
    await bridge.teardown();
  });

  it('leaves the card intact when persistence rejects or claims without acknowledgement', async () => {
    const onAction = vi
      .fn<() => Promise<'acknowledge' | 'claimed-without-ack'>>()
      .mockRejectedValueOnce(new Error('database write failed'))
      .mockResolvedValueOnce('claimed-without-ack');
    const editMessage = vi.fn().mockResolvedValue(undefined);
    const adapter = {
      name: 'answer-failure-test',
      userName: 'NanoClaw',
      postMessage: vi.fn(),
      editMessage,
      addReaction: vi.fn(),
      startTyping: vi.fn(),
      channelIdFromThreadId: (id: string) => id,
      handleWebhook: vi.fn(),
    } as unknown as Adapter;
    const bridge = createChatSdkBridge({ adapter, supportsThreads: false });
    await bridge.setup({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction,
      trackWork: (work) => work,
    });
    const action = {
      actionId: 'ncq:question-1:selected',
      value: 'selected',
      user: { userId: 'user-1' },
      threadId: 'thread-1',
      messageId: 'message-1',
    };

    await expect(chatMocks.actionHandler?.(action)).rejects.toThrow('database write failed');
    await expect(chatMocks.actionHandler?.(action)).resolves.toBeUndefined();
    expect(editMessage).not.toHaveBeenCalled();
    await bridge.teardown();
  });

  it('joins adapter-specific action work to the host shutdown tracker', async () => {
    let release!: () => void;
    const actionWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onUnhandledAction = vi.fn(() => actionWork);
    const trackedWork: Promise<unknown>[] = [];
    const trackWork = <T>(work: Promise<T>): Promise<T> => {
      trackedWork.push(work);
      return work;
    };
    const adapter = {
      name: 'action-test',
      userName: 'NanoClaw',
      postMessage: vi.fn(),
      editMessage: vi.fn(),
      addReaction: vi.fn(),
      startTyping: vi.fn(),
      channelIdFromThreadId: (id: string) => id,
      handleWebhook: vi.fn(),
    } as unknown as Adapter;
    const bridge = createChatSdkBridge({ adapter, supportsThreads: false, onUnhandledAction });
    await bridge.setup({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
      trackWork,
    });

    const handling = chatMocks.actionHandler?.({ actionId: 'fb:up:item:briefing' });
    await Promise.resolve();
    expect(onUnhandledAction).toHaveBeenCalledOnce();
    expect(trackedWork).toEqual([actionWork]);

    release();
    await handling;
    await bridge.teardown();
  });

  it('does not run an adapter-specific action when shutdown wins startup', async () => {
    const onUnhandledAction = vi.fn();
    const adapter = {
      name: 'startup-action-test',
      userName: 'NanoClaw',
      postMessage: vi.fn(),
      editMessage: vi.fn(),
      addReaction: vi.fn(),
      startTyping: vi.fn(),
      channelIdFromThreadId: (id: string) => id,
      handleWebhook: vi.fn(),
    } as unknown as Adapter;
    const bridge = createChatSdkBridge({ adapter, supportsThreads: false, onUnhandledAction });
    await bridge.setup({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
      waitForHostReady: async () => false,
      trackWork: (work) => work,
    });

    await chatMocks.actionHandler?.({ actionId: 'fb:up:item:briefing' });

    expect(onUnhandledAction).not.toHaveBeenCalled();
    await bridge.teardown();
  });

  it('stops a polling adapter before inbound callbacks are discarded', async () => {
    const stopPolling = vi.fn().mockResolvedValue(undefined);
    const postMessage = vi.fn().mockResolvedValue({ id: 'polling-platform-id' });
    const adapter = {
      name: 'polling-test',
      userName: 'NanoClaw',
      stopPolling,
      postMessage,
      editMessage: vi.fn(),
      addReaction: vi.fn(),
      startTyping: vi.fn(),
      channelIdFromThreadId: (id: string) => id,
      handleWebhook: vi.fn(),
    } as unknown as Adapter;
    const bridge = createChatSdkBridge({ adapter, supportsThreads: false });

    await bridge.setup({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    });
    await bridge.stopAccepting?.();
    expect(stopPolling).toHaveBeenCalledOnce();
    await expect(bridge.deliver('polling:test', null, { kind: 'chat', content: { text: 'final' } })).resolves.toBe(
      'polling-platform-id',
    );

    await bridge.teardown();
    expect(stopPolling).toHaveBeenCalledOnce();
  });

  it('propagates a polling-stop failure and still shuts Chat down during teardown', async () => {
    const stopError = new Error('poller refused to stop');
    const stopPolling = vi.fn().mockRejectedValue(stopError);
    const adapter = {
      name: 'polling-stop-failure',
      userName: 'NanoClaw',
      stopPolling,
      postMessage: vi.fn(),
      editMessage: vi.fn(),
      addReaction: vi.fn(),
      startTyping: vi.fn(),
      channelIdFromThreadId: (id: string) => id,
      handleWebhook: vi.fn(),
    } as unknown as Adapter;
    const bridge = createChatSdkBridge({ adapter, supportsThreads: false });
    await bridge.setup({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    });

    await expect(bridge.stopAccepting?.()).rejects.toBe(stopError);
    await expect(bridge.teardown()).rejects.toBeInstanceOf(AggregateError);
    expect(chatMocks.shutdown).toHaveBeenCalledOnce();
  });

  it('stops polling acquired by initialize after shutdown already completed', async () => {
    let finishInitialize!: () => void;
    chatMocks.initialize.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishInitialize = resolve;
        }),
    );
    const stopPolling = vi.fn().mockResolvedValue(undefined);
    const adapter = {
      name: 'late-initialize',
      userName: 'NanoClaw',
      stopPolling,
      postMessage: vi.fn(),
      editMessage: vi.fn(),
      addReaction: vi.fn(),
      startTyping: vi.fn(),
      channelIdFromThreadId: (id: string) => id,
      handleWebhook: vi.fn(),
    } as unknown as Adapter;
    const bridge = createChatSdkBridge({ adapter, supportsThreads: false });
    const setup = bridge.setup({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    });
    await vi.waitFor(() => expect(chatMocks.initialize).toHaveBeenCalledOnce());

    await bridge.stopAccepting?.();
    expect(stopPolling).toHaveBeenCalledOnce();
    finishInitialize();

    await expect(setup).rejects.toThrow('completed after inbound shutdown began');
    expect(stopPolling).toHaveBeenCalledTimes(2);
    expect(chatMocks.shutdown).toHaveBeenCalledOnce();
  });

  it('cancels a scheduled Gateway reconnect while keeping outbound delivery usable', async () => {
    vi.useFakeTimers();
    let rejectListener: ((error: Error) => void) | undefined;
    const postMessage = vi.fn().mockResolvedValue({ id: 'final-platform-id' });
    const startGatewayListener = vi.fn(
      async (options: { waitUntil?: (task: Promise<unknown>) => void }, _duration: number, _signal: AbortSignal) => {
        const listener = new Promise<void>((_resolve, reject) => {
          rejectListener = reject;
        });
        options.waitUntil?.(listener);
        return new Response(null, { status: 200 });
      },
    );
    const adapter = {
      name: 'gateway-test',
      userName: 'NanoClaw',
      startGatewayListener,
      postMessage,
      editMessage: vi.fn(),
      addReaction: vi.fn(),
      startTyping: vi.fn(),
      channelIdFromThreadId: (id: string) => id,
      handleWebhook: vi.fn(),
    } as unknown as Adapter;
    const bridge = createChatSdkBridge({ adapter, supportsThreads: true });

    await bridge.setup({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    });
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
    expect(startGatewayListener).toHaveBeenCalledOnce();

    rejectListener?.(new Error('gateway disconnected'));
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);

    await bridge.stopAccepting?.();
    expect(vi.getTimerCount()).toBe(0);
    await expect(
      bridge.deliver('gateway:test', null, { kind: 'chat', content: { text: 'final outbound' } }),
    ).resolves.toBe('final-platform-id');

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(startGatewayListener).toHaveBeenCalledOnce();
    await bridge.teardown();
    expect(chatMocks.shutdown).toHaveBeenCalledOnce();
  });
});
