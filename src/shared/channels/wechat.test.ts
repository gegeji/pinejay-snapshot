import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';

import type { ChannelInboundPolicy } from '../contracts/host-hooks.js';
import type {
  ChannelAdapter,
  ChannelSetup,
  OutboundMessage,
  PlatformCallPart,
  PlatformCallReceiptController,
} from './adapter.js';

const TEST_DIR = path.join(os.tmpdir(), `nanoclaw-wechat-test-${process.pid}`);

vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js');
  return { ...actual, DATA_DIR: TEST_DIR };
});

vi.mock('../env.js', async () => {
  const actual = await vi.importActual<typeof import('../env.js')>('../env.js');
  return {
    ...actual,
    readEnvFile: (keys: string[]) => {
      const out: Record<string, string> = {};
      for (const k of keys) {
        if (k === 'WECHAT_ENABLED') out[k] = 'true';
      }
      return out;
    },
  };
});

const sendTextMock = vi.fn();
const sendMediaMock = vi.fn();
const startMock = vi.fn().mockResolvedValue(undefined);
const onMock = vi.fn();
const stopMock = vi.fn();
const extractTextMock = vi.fn().mockReturnValue('');
const loginMock = vi.fn();
const inboundMediaMock = vi.fn().mockReturnValue([]);
const downloadInboundMediaMock = vi.fn();
const getContextTokenMock = vi.fn().mockReturnValue(undefined);
const chOutcomeMock = vi.fn().mockReturnValue({ kind: 'not-intercepted' });
const isChForOwnerMock = vi.fn(
  ({ senderId, text }: { senderId: string; text: string }) => senderId !== 'wechat:intruder' && text.startsWith('/ch'),
);
const testChPolicy: ChannelInboundPolicy = {
  name: 'test /ch',
  channelTypes: ['wechat'],
  claims: (event) => !event.isGroup && event.text.startsWith('/ch'),
  accepts: (event) => isChForOwnerMock({ senderId: event.senderId ?? '', text: event.text }),
  handle(event) {
    const outcome = chOutcomeMock({ senderId: event.senderId, platformId: event.platformId, text: event.text }) as
      { kind: 'intercepted'; reply: string } | { kind: 'rejected' } | { kind: 'not-intercepted' };
    if (outcome.kind === 'intercepted') return { decision: 'handled', reason: 'test', reply: outcome.reply };
    if (outcome.kind === 'rejected') return { decision: 'refused', reason: 'test' };
    return { decision: 'continue' };
  },
};
const isNetworkAvailableMock = vi.fn().mockResolvedValue(true);
const nextDelayMsMock = vi.fn().mockReturnValue(24 * 60 * 60 * 1000);

const recordRuntimeEventMock = vi.fn();
vi.mock('../db/runtime-events.js', () => ({ recordRuntimeEvent: recordRuntimeEventMock }));

vi.mock('../util/backoff.js', () => ({
  isNetworkAvailable: isNetworkAvailableMock,
  nextDelayMs: nextDelayMsMock,
}));

vi.mock('./wechat/login.js', () => ({ loginWithQr: loginMock }));

vi.mock('./wechat/client.js', () => {
  class FakeWechatClient {
    static extractText(msg: unknown): string {
      return extractTextMock(msg);
    }
    static inboundMedia(msg: unknown): unknown[] {
      return inboundMediaMock(msg);
    }
    on = onMock;
    start = startMock;
    stop = stopMock;
    sendText = sendTextMock;
    sendMedia = sendMediaMock;
    getContextToken = getContextTokenMock;
    downloadInboundMedia = downloadInboundMediaMock;
    constructor(_opts?: unknown) {}
  }
  return { WechatClient: FakeWechatClient };
});

function seedAuthFile(): void {
  const subdir = path.join(TEST_DIR, 'wechat');
  fs.mkdirSync(subdir, { recursive: true });
  fs.writeFileSync(
    path.join(subdir, 'auth.json'),
    JSON.stringify({
      botToken: 't',
      accountId: 'acct-1',
      baseUrl: 'https://example.invalid',
      operatorUserId: 'op-1',
    }),
  );
}

beforeEach(() => {
  extractTextMock.mockReset().mockReturnValue('');
  inboundMediaMock.mockReset().mockReturnValue([]);
  loginMock.mockReset();
  downloadInboundMediaMock.mockReset();
  chOutcomeMock.mockReset().mockReturnValue({ kind: 'not-intercepted' });
  isChForOwnerMock
    .mockReset()
    .mockImplementation(
      ({ senderId, text }: { senderId: string; text: string }) =>
        senderId !== 'wechat:intruder' && text.startsWith('/ch'),
    );
});

async function loadWechatAdapter(setupOverrides: Partial<ChannelSetup> = {}): Promise<ChannelAdapter> {
  await import('./wechat.js');
  const { getChannelAdapter, initChannelAdapters, installExtensionChannels } = await import('./channel-registry.js');
  installExtensionChannels({ channelAdapters: [], channelInboundPolicies: [{ policy: testChPolicy }] });
  const setup: ChannelSetup = {
    onInbound: () => {},
    onInboundEvent: () => {},
    onMetadata: () => {},
    onAction: () => 'acknowledge',
    consumeInboundAtomically: (_platformId, _threadId, _message, consume) => consume(),
    ...setupOverrides,
  };
  await initChannelAdapters(() => setup);
  const adapter = getChannelAdapter('wechat');
  if (!adapter) throw new Error('wechat adapter not registered');
  return adapter;
}

function platformPartIdentity(part: PlatformCallPart): string {
  return JSON.stringify({
    kind: part.kind,
    content: part.content,
    files: part.files?.map((file) => ({
      filename: file.filename,
      mimeType: file.mimeType ?? null,
      data: file.data.toString('base64'),
    })),
  });
}

function receiptControllerForAttempt(completed: Map<string, string | null>): PlatformCallReceiptController {
  const occurrences = new Map<string, number>();
  return {
    async send(part, call) {
      const fingerprint = platformPartIdentity(part);
      const occurrence = occurrences.get(fingerprint) ?? 0;
      occurrences.set(fingerprint, occurrence + 1);
      const key = `${fingerprint}:${occurrence}`;
      if (completed.has(key)) return completed.get(key) ?? undefined;
      const id = await call();
      completed.set(key, id ?? null);
      return id;
    },
  };
}

describe('WeChat adapter — deliver() failure handling (CR-6)', () => {
  it('passes persisted reply context to both text and media after a fresh client starts', async () => {
    fs.writeFileSync(
      path.join(TEST_DIR, 'wechat', 'contexts.json'),
      JSON.stringify({ 'acct-1': { 'user-42': 'persisted-context' } }),
    );
    const adapter = await loadWechatAdapter();
    sendTextMock.mockResolvedValueOnce('text-id');
    await adapter.deliver('wechat:user-42', null, { kind: 'chat', content: { text: 'hello' } });
    expect(sendTextMock).toHaveBeenCalledWith('user-42', 'hello', 'persisted-context');
    sendMediaMock.mockResolvedValueOnce('media-id');
    await adapter.deliver('wechat:user-42', null, {
      kind: 'chat',
      content: { text: 'caption' },
      files: [{ filename: 'test.png', mimeType: 'image/png', data: Buffer.from('png') }],
    });
    expect(sendTextMock).toHaveBeenLastCalledWith('user-42', 'caption', 'persisted-context');
    expect(sendMediaMock).toHaveBeenCalledWith(
      'user-42',
      { data: Buffer.from('png'), filename: 'test.png' },
      'persisted-context',
    );
    const receive = onMock.mock.calls.find(([name]) => name === 'message')?.[1];
    expect(receive).toBeTypeOf('function');
    receive({
      message_type: 1,
      from_user_id: 'user-42',
      context_token: 'fresh-context',
      message_id: 'fresh-inbound',
    });
    expect(
      JSON.parse(fs.readFileSync(path.join(TEST_DIR, 'wechat', 'contexts.json'), 'utf8'))['acct-1']['user-42'],
    ).toBe('fresh-context');
  });
  beforeEach(() => {
    fs.mkdirSync(TEST_DIR, { recursive: true });
    seedAuthFile();
    sendTextMock.mockReset();
    sendMediaMock.mockReset();
    startMock.mockClear();
    onMock.mockClear();
    stopMock.mockClear();
    vi.resetModules();
  });

  afterEach(async () => {
    const { teardownChannelAdapters } = await import('./channel-registry.js');
    await teardownChannelAdapters().catch(() => {});
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('throws when client.sendText rejects (so delivery.ts retry path runs)', async () => {
    const adapter = await loadWechatAdapter();

    const platformError = new Error('iLink 502 Bad Gateway');
    sendTextMock.mockRejectedValueOnce(platformError);

    const message: OutboundMessage = {
      kind: 'chat',
      content: { text: 'this should not be silently dropped' },
    };

    await expect(adapter.deliver('wechat:user-42', null, message)).rejects.toBe(platformError);
  });

  it('returns the platform message id on success', async () => {
    const adapter = await loadWechatAdapter();
    sendTextMock.mockResolvedValueOnce('plat-msg-id-1');

    const message: OutboundMessage = {
      kind: 'chat',
      content: { text: 'hello' },
    };

    const result = await adapter.deliver('wechat:user-42', null, message);
    expect(result).toBe('plat-msg-id-1');
    expect(sendTextMock).toHaveBeenCalledWith('user-42', 'hello', undefined);
  });
});

describe('WeChat adapter — two-phase shutdown', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fs.mkdirSync(TEST_DIR, { recursive: true });
    seedAuthFile();
    sendTextMock.mockReset();
    sendMediaMock.mockReset();
    startMock.mockReset();
    startMock.mockRejectedValueOnce(new Error('poll failed'));
    onMock.mockClear();
    stopMock.mockClear();
    isNetworkAvailableMock.mockReset();
    isNetworkAvailableMock.mockResolvedValue(true);
    nextDelayMsMock.mockClear();
    nextDelayMsMock.mockReturnValue(24 * 60 * 60 * 1000);
    vi.resetModules();
  });

  afterEach(async () => {
    const { teardownChannelAdapters } = await import('./channel-registry.js');
    await teardownChannelAdapters().catch(() => {});
    startMock.mockReset();
    startMock.mockResolvedValue(undefined);
    isNetworkAvailableMock.mockReset();
    isNetworkAvailableMock.mockResolvedValue(true);
    nextDelayMsMock.mockReset();
    nextDelayMsMock.mockReturnValue(24 * 60 * 60 * 1000);
    vi.useRealTimers();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('cancels a 24-hour retry immediately without disabling final outbound delivery', async () => {
    const adapter = await loadWechatAdapter();
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(startMock).toHaveBeenCalledOnce();
    expect(nextDelayMsMock).toHaveBeenCalled();

    await adapter.stopAccepting?.();
    sendTextMock.mockResolvedValueOnce('final-id');
    await expect(
      adapter.deliver('wechat:user-42', null, { kind: 'chat', content: { text: 'final outbound' } }),
    ).resolves.toBe('final-id');

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(startMock).toHaveBeenCalledOnce();
  });

  it('does not start polling when stopAccepting wins a pending network probe', async () => {
    let resolveNetwork: ((available: boolean) => void) | undefined;
    isNetworkAvailableMock.mockReset();
    isNetworkAvailableMock.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveNetwork = resolve;
        }),
    );
    startMock.mockReset();
    startMock.mockResolvedValue(undefined);

    const adapter = await loadWechatAdapter();
    await Promise.resolve();
    const stopped = adapter.stopAccepting?.();
    resolveNetwork?.(true);
    await stopped;

    expect(startMock).not.toHaveBeenCalled();
  });

  it('tracks every EventEmitter message callback in the host shutdown wait', async () => {
    let releaseInbound!: () => void;
    const inboundWork = new Promise<void>((resolve) => {
      releaseInbound = resolve;
    });
    const tracked: Promise<unknown>[] = [];
    await loadWechatAdapter({
      onInbound: () => inboundWork,
      trackWork: <T>(work: Promise<T>): Promise<T> => {
        tracked.push(work);
        return work;
      },
    });
    const messageListener = onMock.mock.calls.find(([event]) => event === 'message')?.[1] as
      ((message: unknown) => void) | undefined;
    expect(messageListener).toBeDefined();

    messageListener?.({
      message_type: 1,
      message_id: '17',
      from_user_id: 'operator',
      create_time_ms: Date.now(),
    });
    await Promise.resolve();
    expect(tracked).toHaveLength(1);

    releaseInbound();
    await tracked[0];
  });

  it('writes a normal non-empty DM receipt before the callback reaches its first await', async () => {
    extractTextMock.mockReturnValue('hello');
    let releaseInbound!: () => void;
    const inboundWork = new Promise<void>((resolve) => {
      releaseInbound = resolve;
    });
    const onInbound = vi.fn<ChannelSetup['onInbound']>(() => inboundWork);
    await loadWechatAdapter({ onInbound });
    const messageListener = onMock.mock.calls.find(([event]) => event === 'message')?.[1] as
      ((message: unknown) => void) | undefined;

    messageListener?.({
      message_type: 1,
      message_id: '18',
      from_user_id: 'operator',
      create_time_ms: Date.now(),
    });

    expect(onInbound).toHaveBeenCalledOnce();
    expect(onInbound.mock.calls[0]?.[2]).toMatchObject({ id: '18', content: { text: 'hello' } });
    releaseInbound();
  });

  it('marks an intercepted /ch terminal before awaiting its remote reply and never routes it normally', async () => {
    extractTextMock.mockReturnValue('/ch help');
    chOutcomeMock.mockReturnValue({ kind: 'intercepted', reply: 'help text' });
    let finishReply!: () => void;
    sendTextMock.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finishReply = () => resolve('reply-id');
        }),
    );
    const atomicConsumeCall = vi.fn();
    const consumeInboundAtomically: NonNullable<ChannelSetup['consumeInboundAtomically']> = (
      platformId,
      threadId,
      message,
      consume,
    ) => {
      atomicConsumeCall(platformId, threadId, message);
      return consume();
    };
    const onInbound = vi.fn<ChannelSetup['onInbound']>();
    await loadWechatAdapter({ consumeInboundAtomically, onInbound });
    const messageListener = onMock.mock.calls.find(([event]) => event === 'message')?.[1] as
      ((message: unknown) => void) | undefined;

    messageListener?.({
      message_type: 1,
      message_id: '19',
      from_user_id: 'operator',
      create_time_ms: Date.now(),
    });

    expect(atomicConsumeCall).toHaveBeenCalledOnce();
    expect(atomicConsumeCall.mock.calls[0]?.[2]).toMatchObject({ id: '19', content: { text: '/ch help' } });
    expect(sendTextMock).toHaveBeenCalledWith('operator', 'help text');
    expect(atomicConsumeCall.mock.invocationCallOrder[0]).toBeLessThan(sendTextMock.mock.invocationCallOrder[0]!);
    expect(onInbound).not.toHaveBeenCalled();
    finishReply();
  });

  it('journals and terminalizes an owner /ch command without applying it when shutdown wins startup', async () => {
    extractTextMock.mockReturnValue('/ch work');
    const onInboundObserved = vi.fn<NonNullable<ChannelSetup['onInboundObserved']>>();
    const completeInboundWithoutRouting = vi.fn<NonNullable<ChannelSetup['completeInboundWithoutRouting']>>();
    const atomicConsumeCall = vi.fn();
    const consumeInboundAtomically: NonNullable<ChannelSetup['consumeInboundAtomically']> = (
      platformId,
      threadId,
      message,
      consume,
    ) => {
      atomicConsumeCall(platformId, threadId, message);
      return consume();
    };
    const onInbound = vi.fn<ChannelSetup['onInbound']>();
    await loadWechatAdapter({
      onInboundObserved,
      waitForHostReady: async () => false,
      completeInboundWithoutRouting,
      consumeInboundAtomically,
      onInbound,
    });
    const messageListener = onMock.mock.calls.find(([event]) => event === 'message')?.[1] as
      ((message: unknown) => Promise<void>) | undefined;

    await messageListener?.({
      message_type: 1,
      message_id: '191',
      from_user_id: 'operator',
      create_time_ms: Date.now(),
    });

    expect(onInboundObserved).toHaveBeenCalledOnce();
    expect(completeInboundWithoutRouting).toHaveBeenCalledOnce();
    expect(atomicConsumeCall).not.toHaveBeenCalled();
    expect(onInbound).not.toHaveBeenCalled();
    expect(sendTextMock).not.toHaveBeenCalled();
  });

  it('does not route an owner /ch to the agent when authorization is revoked during startup wait', async () => {
    extractTextMock.mockReturnValue('/ch work');
    chOutcomeMock.mockReturnValue({ kind: 'rejected' });
    const onInbound = vi.fn<ChannelSetup['onInbound']>();
    const consumeInboundAtomically: NonNullable<ChannelSetup['consumeInboundAtomically']> = (
      _platformId,
      _threadId,
      _message,
      consume,
    ) => consume();
    await loadWechatAdapter({ waitForHostReady: async () => true, consumeInboundAtomically, onInbound });
    const messageListener = onMock.mock.calls.find(([event]) => event === 'message')?.[1] as
      ((message: unknown) => Promise<void>) | undefined;

    await messageListener?.({
      message_type: 1,
      message_id: '1911',
      from_user_id: 'operator',
      create_time_ms: Date.now(),
    });

    expect(chOutcomeMock).toHaveBeenCalledOnce();
    expect(onInbound).not.toHaveBeenCalled();
    expect(sendTextMock).not.toHaveBeenCalled();
  });

  it('restores a non-owner /ch candidate and routes it as ordinary chat', async () => {
    extractTextMock.mockReturnValue('/ch work');
    const onInboundObserved = vi.fn<NonNullable<ChannelSetup['onInboundObserved']>>();
    const onInbound = vi.fn<ChannelSetup['onInbound']>();
    await loadWechatAdapter({ onInboundObserved, onInbound });
    const messageListener = onMock.mock.calls.find(([event]) => event === 'message')?.[1] as
      ((message: unknown) => Promise<void>) | undefined;

    await messageListener?.({
      message_type: 1,
      message_id: '192',
      from_user_id: 'intruder',
      create_time_ms: Date.now(),
    });

    expect(onInboundObserved).toHaveBeenCalledTimes(2);
    expect(onInboundObserved.mock.calls[0]?.[2]).toMatchObject({ replayDisposition: 'discard' });
    expect(onInboundObserved.mock.calls[1]?.[2]).not.toHaveProperty('replayDisposition');
    expect(onInbound).toHaveBeenCalledOnce();
    expect(onInbound.mock.calls[0]?.[2]).toMatchObject({ content: { text: '/ch work' } });
  });

  it.each(['intercept', 'commit'] as const)(
    'terminalizes the local /ch receipt without routing when %s fails',
    async (failurePoint) => {
      extractTextMock.mockReturnValue('/ch help');
      if (failurePoint === 'intercept') {
        chOutcomeMock.mockImplementationOnce(() => {
          throw new Error('local command failed');
        });
      } else {
        chOutcomeMock.mockReturnValue({ kind: 'intercepted', reply: 'help text' });
      }
      const consumeInboundAtomically: NonNullable<ChannelSetup['consumeInboundAtomically']> = (
        _platformId,
        _threadId,
        _message,
        consume,
      ) => {
        const outcome = consume();
        if (failurePoint === 'commit') throw new Error('journal commit failed');
        return outcome;
      };
      const onInbound = vi.fn<ChannelSetup['onInbound']>();
      const completeInboundWithoutRouting = vi.fn<NonNullable<ChannelSetup['completeInboundWithoutRouting']>>();
      await loadWechatAdapter({ consumeInboundAtomically, completeInboundWithoutRouting, onInbound });
      const messageListener = onMock.mock.calls.find(([event]) => event === 'message')?.[1] as
        ((message: unknown) => void) | undefined;

      messageListener?.({
        message_type: 1,
        message_id: failurePoint === 'intercept' ? 20 : 21,
        from_user_id: 'operator',
        create_time_ms: Date.now(),
      });

      expect(completeInboundWithoutRouting).toHaveBeenCalledOnce();
      expect(completeInboundWithoutRouting.mock.calls[0]?.[2]).toMatchObject({
        content: { text: '/ch help' },
        replayDisposition: 'discard',
      });
      expect(onInbound).not.toHaveBeenCalled();
      expect(sendTextMock).not.toHaveBeenCalled();
    },
  );

  it.each(['missing', 'corrupt'])('skips %s auth without QR login and starts other channels', async (state) => {
    const auth = path.join(TEST_DIR, 'wechat', 'auth.json');
    if (state === 'missing') fs.rmSync(auth);
    else fs.writeFileSync(auth, '{');
    await import('./wechat.js');
    const { initChannelAdapters, registerChannelAdapter } = await import('./channel-registry.js');
    const otherSetup = vi.fn();
    registerChannelAdapter('test-next', {
      factory: () => ({
        name: 'test-next',
        channelType: 'test-next',
        supportsThreads: false,
        isConnected: () => true,
        setup: otherSetup,
        teardown: async () => {},
        deliver: async () => undefined,
      }),
    });
    const result = await initChannelAdapters(() => ({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    }));
    expect(result).toEqual({ started: ['test-next'], skipped: ['wechat'], failed: [] });
    expect(otherSetup).toHaveBeenCalledOnce();
    expect(loginMock).not.toHaveBeenCalled();
    expect(startMock).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(TEST_DIR, 'wechat', 'qr.txt'))).toBe(false);
  });

  it('restores saved authentication without QR login', async () => {
    await loadWechatAdapter();
    expect(loginMock).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(startMock).toHaveBeenCalled());
  });

  it('closes a restored client when shutdown wins during setup', async () => {
    await import('./wechat.js');
    const { initChannelAdapters, stopAcceptingChannelAdapterStarts, stopAcceptingChannelAdapters } =
      await import('./channel-registry.js');
    const initialization = initChannelAdapters(() => ({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    }));
    await Promise.resolve();

    stopAcceptingChannelAdapterStarts();
    const stopping = stopAcceptingChannelAdapters();

    await expect(stopping).resolves.toBeUndefined();
    await expect(initialization).rejects.toThrow('Channel adapter startup stopped');
    expect(stopMock).toHaveBeenCalledOnce();
    expect(startMock).not.toHaveBeenCalled();
  });
});

describe('WeChat adapter — deliver() file handling', () => {
  beforeEach(() => {
    fs.mkdirSync(TEST_DIR, { recursive: true });
    seedAuthFile();
    sendTextMock.mockReset();
    sendMediaMock.mockReset();
    startMock.mockClear();
    onMock.mockClear();
    stopMock.mockClear();
    vi.resetModules();
  });

  afterEach(async () => {
    const { teardownChannelAdapters } = await import('./channel-registry.js');
    await teardownChannelAdapters().catch(() => {});
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('sends the caption as text, then the file, and returns the first message id', async () => {
    const adapter = await loadWechatAdapter();
    sendTextMock.mockResolvedValueOnce('plat-caption-id');
    sendMediaMock.mockResolvedValueOnce('plat-media-id-1');

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const message: OutboundMessage = {
      kind: 'widget_attachment',
      content: { text: 'Widget Title — https://example.invalid/w/abc' },
      files: [{ filename: 'widget.png', data: pngBytes }],
    };

    const result = await adapter.deliver('wechat:user-42', null, message);

    expect(result).toBe('plat-caption-id');
    expect(sendTextMock).toHaveBeenCalledWith('user-42', 'Widget Title — https://example.invalid/w/abc', undefined);
    expect(sendMediaMock).toHaveBeenCalledWith('user-42', { data: pngBytes, filename: 'widget.png' }, undefined);
    expect(sendTextMock.mock.invocationCallOrder[0]).toBeLessThan(sendMediaMock.mock.invocationCallOrder[0]!);
  });

  it('sends no caption text when the message has files only', async () => {
    const adapter = await loadWechatAdapter();
    sendMediaMock.mockResolvedValueOnce('plat-media-id-2');

    const message: OutboundMessage = {
      kind: 'widget_attachment',
      content: {},
      files: [{ filename: 'pic.jpg', data: Buffer.from([0xff, 0xd8, 0xff]) }],
    };

    expect(await adapter.deliver('wechat:user-42', null, message)).toBe('plat-media-id-2');
    expect(sendMediaMock).toHaveBeenCalledTimes(1);
    expect(sendTextMock).not.toHaveBeenCalled();
  });

  it('rethrows a retryable media failure unchanged', async () => {
    const adapter = await loadWechatAdapter();
    const platformError = new Error('CDN upload server error');
    sendMediaMock.mockRejectedValueOnce(platformError);

    await expect(
      adapter.deliver('wechat:user-42', null, {
        kind: 'widget_attachment',
        content: {},
        files: [{ filename: 'widget.png', data: Buffer.from([0x89, 0x50]) }],
      }),
    ).rejects.toBe(platformError);
  });

  it('turns a failure no retry can fix into PermanentDeliveryError', async () => {
    const { WechatPermanentError } = await import('./wechat/protocol.js');
    const { PermanentDeliveryError } = await import('../../core/delivery/delivery-errors.js');
    const adapter = await loadWechatAdapter();
    sendMediaMock.mockRejectedValueOnce(
      new WechatPermanentError(
        'getUploadUrl returned neither upload_full_url nor upload_param',
        'wechat-upload-url-missing',
      ),
    );

    const error = await adapter
      .deliver('wechat:user-42', null, {
        kind: 'widget_attachment',
        content: {},
        files: [{ filename: 'widget.png', data: Buffer.from([0x89, 0x50]) }],
      })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(PermanentDeliveryError);
    expect((error as InstanceType<typeof PermanentDeliveryError>).reason).toBe('wechat-upload-url-missing');
  });

  it('resumes two identical attachments at the failed occurrence without resending the successful first one', async () => {
    const adapter = await loadWechatAdapter();
    const secondError = new Error('second attachment failed');
    sendMediaMock
      .mockResolvedValueOnce('plat-first')
      .mockRejectedValueOnce(secondError)
      .mockResolvedValueOnce('plat-second');
    const identicalFile = { filename: 'same.bin', data: Buffer.from('same bytes') };
    const message: OutboundMessage = {
      kind: 'chat',
      content: {},
      files: [identicalFile, identicalFile],
    };
    const completed = new Map<string, string | null>();

    await expect(adapter.deliver('wechat:user-42', null, message, receiptControllerForAttempt(completed))).rejects.toBe(
      secondError,
    );
    await expect(
      adapter.deliver('wechat:user-42', null, message, receiptControllerForAttempt(completed)),
    ).resolves.toBe('plat-first');

    expect(sendMediaMock).toHaveBeenCalledTimes(3);
  });

  it('does not repeat the caption or a delivered file when a later file fails', async () => {
    const adapter = await loadWechatAdapter();
    const sent: string[] = [];
    let failTail = true;
    sendTextMock.mockImplementation(async (_to: string, text: string) => {
      sent.push(`text:${text}`);
      return `plat-${text}`;
    });
    sendMediaMock.mockImplementation(async (_to: string, file: { data: Buffer }) => {
      const body = file.data.toString('utf8');
      sent.push(`file:${body}`);
      if (body === 'B' && failTail) {
        failTail = false;
        throw new Error('tail failed');
      }
      return `plat-${body}`;
    });
    const completed = new Map<string, string | null>();
    const message: OutboundMessage = {
      kind: 'chat',
      content: { text: 'caption' },
      files: [
        { filename: 'a.bin', data: Buffer.from('A') },
        { filename: 'b.bin', data: Buffer.from('B') },
      ],
    };

    await expect(
      adapter.deliver('wechat:user-42', null, message, receiptControllerForAttempt(completed)),
    ).rejects.toThrow('tail failed');
    await expect(
      adapter.deliver('wechat:user-42', null, message, receiptControllerForAttempt(completed)),
    ).resolves.toBe('plat-caption');

    expect(sent).toEqual(['text:caption', 'file:A', 'file:B', 'file:B']);
  });

  it('falls back to sendText path unchanged when no files present', async () => {
    const adapter = await loadWechatAdapter();
    sendTextMock.mockResolvedValueOnce('plat-text-id-3');

    const message: OutboundMessage = {
      kind: 'chat',
      content: { text: 'plain text' },
    };

    const result = await adapter.deliver('wechat:user-42', null, message);
    expect(result).toBe('plat-text-id-3');
    expect(sendTextMock).toHaveBeenCalledWith('user-42', 'plain text', undefined);
    expect(sendMediaMock).not.toHaveBeenCalled();
  });
});

describe('WeChat adapter — inbound media, quotes and login state', () => {
  beforeEach(() => {
    fs.mkdirSync(TEST_DIR, { recursive: true });
    seedAuthFile();
    onMock.mockClear();
    startMock.mockClear();
    recordRuntimeEventMock.mockReset();
    vi.resetModules();
  });

  afterEach(async () => {
    const { teardownChannelAdapters } = await import('./channel-registry.js');
    await teardownChannelAdapters().catch(() => {});
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  function listener(event: string): (...args: unknown[]) => void {
    const found = onMock.mock.calls.find(([name]) => name === event)?.[1];
    if (typeof found !== 'function') throw new Error(`no ${event} listener`);
    return found as (...args: unknown[]) => void;
  }

  it('writes the receipt with pending attachments, then routes the decrypted media', async () => {
    extractTextMock.mockReturnValue('[图片] [文件]');
    inboundMediaMock.mockReturnValue([
      { kind: 'image', name: 'image', item: {} },
      { kind: 'file', name: 'notes.pdf', item: {} },
    ]);
    downloadInboundMediaMock
      .mockResolvedValueOnce({ data: Buffer.from('png-bytes'), name: 'image.png', mimeType: 'image/png' })
      .mockRejectedValueOnce(new Error('media is 30000000 bytes, above the limit'));
    const onInboundObserved = vi.fn();
    const onInbound = vi.fn<ChannelSetup['onInbound']>(async () => {});
    await loadWechatAdapter({ onInbound, onInboundObserved });

    listener('message')({ message_type: 1, message_id: '7390123456789012345', from_user_id: 'user-42', item_list: [] });
    expect(onInboundObserved).toHaveBeenCalledOnce();
    expect(onInboundObserved.mock.calls[0]?.[2]).toMatchObject({
      id: '7390123456789012345',
      content: {
        text: '[图片] [文件]',
        attachments: [
          { type: 'image', status: 'pending', name: 'image' },
          { type: 'file', status: 'pending', name: 'notes.pdf' },
        ],
      },
    });

    await vi.waitFor(() => expect(onInbound).toHaveBeenCalledOnce());
    const routed = onInbound.mock.calls[0]![2] as { content: { attachments: Record<string, unknown>[] } };
    expect(routed.content.attachments).toEqual([
      {
        type: 'image',
        status: 'available',
        name: 'image.png',
        mimeType: 'image/png',
        size: 9,
        data: Buffer.from('png-bytes').toString('base64'),
      },
      { type: 'file', status: 'unavailable', name: 'notes.pdf', reason: 'media is 30000000 bytes, above the limit' },
    ]);
  });

  it('passes the quoted message of a reply to the router', async () => {
    extractTextMock.mockReturnValue('yes');
    const onInbound = vi.fn<ChannelSetup['onInbound']>(async () => {});
    await loadWechatAdapter({ onInbound });
    listener('message')({
      message_type: 1,
      message_id: '9',
      from_user_id: 'user-42',
      item_list: [
        { type: 1, text_item: { text: 'yes' } },
        { type: 1, ref_msg: { svr_id: '8', message_item: { type: 1, text_item: { text: '周五开会吗' } } } },
      ],
    });
    await vi.waitFor(() => expect(onInbound).toHaveBeenCalledOnce());
    expect(onInbound.mock.calls[0]![2]).toMatchObject({ content: { replyTo: { id: '8', text: '周五开会吗' } } });
  });

  it('records an expired login and its restore as runtime events', async () => {
    const adapter = await loadWechatAdapter();
    expect(adapter.isConnected()).toBe(true);
    listener('sessionExpired')(new Error('getUpdates ret=-14'));
    expect(adapter.isConnected()).toBe(false);
    expect(recordRuntimeEventMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        severity: 'warn',
        detail: {
          kind: 'channel.session-expired',
          channelType: 'wechat',
          accountId: 'acct-1',
          error: 'getUpdates ret=-14',
        },
      }),
    );
    listener('sessionRestored')();
    expect(adapter.isConnected()).toBe(true);
    expect(recordRuntimeEventMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        severity: 'info',
        detail: { kind: 'channel.session-restored', channelType: 'wechat', accountId: 'acct-1' },
      }),
    );
  });
});
