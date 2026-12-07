import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';

import type { ChannelAdapter, ChannelSetup, InboundMessage, OutboundMessage } from './adapter.js';

vi.mock('../../core/container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../config.js', async () => {
  const actual = await vi.importActual('../config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-channels' };
});

const TEST_DIR = '/tmp/nanoclaw-test-channels';

function now() {
  return new Date().toISOString();
}

function createMockAdapter(
  channelType: string,
): ChannelAdapter & { delivered: OutboundMessage[]; inbound: InboundMessage[] } {
  const delivered: OutboundMessage[] = [];
  const inbound: InboundMessage[] = [];
  let setupConfig: ChannelSetup | null = null;

  return {
    name: channelType,
    channelType,
    supportsThreads: false,
    delivered,
    inbound,

    async setup(config: ChannelSetup) {
      setupConfig = config;
    },

    async teardown() {
      setupConfig = null;
    },

    isConnected() {
      return setupConfig !== null;
    },

    async deliver(
      _platformId: string,
      _threadId: string | null,
      message: OutboundMessage,
    ): Promise<string | undefined> {
      delivered.push(message);
      return undefined;
    },

    async setTyping() {},
  };
}

describe('channel registry', () => {
  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('should register and retrieve channel adapters', async () => {
    const { registerChannelAdapter, getRegisteredChannelNames, getChannelContainerConfig } =
      await import('./channel-registry.js');

    registerChannelAdapter('test-channel', {
      factory: () => createMockAdapter('test'),
      containerConfig: {
        env: { TEST_KEY: 'value' },
      },
    });

    expect(getRegisteredChannelNames()).toContain('test-channel');
    expect(getChannelContainerConfig('test-channel')).toEqual({
      env: { TEST_KEY: 'value' },
    });
  });

  it('registers extension-owned adapters and refuses a name a core channel took', async () => {
    const { registerChannelAdapter, getRegisteredChannelNames, installExtensionChannels } =
      await import('./channel-registry.js');
    registerChannelAdapter('core-taken', { factory: () => createMockAdapter('core') });

    installExtensionChannels({
      channelAdapters: [{ name: 'extension-panel', registration: { factory: () => createMockAdapter('panel') } }],
      channelInboundPolicies: [],
    });
    expect(getRegisteredChannelNames()).toContain('extension-panel');
    expect(() =>
      installExtensionChannels({
        channelAdapters: [{ name: 'core-taken', registration: { factory: () => createMockAdapter('x') } }],
        channelInboundPolicies: [],
      }),
    ).toThrow('Channel adapter core-taken is already registered');
  });

  it('should skip adapters that return null (missing credentials)', async () => {
    const { registerChannelAdapter, initChannelAdapters, getActiveAdapters } = await import('./channel-registry.js');

    registerChannelAdapter('no-creds', {
      factory: () => null,
    });

    await initChannelAdapters(() => ({
      conversations: [],
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    }));

    const active = getActiveAdapters();
    const noCreds = active.find((a) => a.name === 'no-creds');
    expect(noCreds).toBeUndefined();
  });

  it('initializes only the explicitly named adapters', async () => {
    const { registerChannelAdapter, initChannelAdapters } = await import('./channel-registry.js');
    const selectedFactory = vi.fn(() => null);
    const deferredFactory = vi.fn(() => null);
    registerChannelAdapter('selected-test-channel', { factory: selectedFactory });
    registerChannelAdapter('deferred-test-channel', { factory: deferredFactory });

    const result = await initChannelAdapters(
      () => ({
        conversations: [],
        onInbound: () => {},
        onInboundEvent: () => {},
        onMetadata: () => {},
        onAction: () => 'acknowledge',
      }),
      ['selected-test-channel'],
    );

    expect(result.skipped).toEqual(['selected-test-channel']);
    expect(selectedFactory).toHaveBeenCalledOnce();
    expect(deferredFactory).not.toHaveBeenCalled();
  });

  it('initializes nothing, and fails nothing, when the named list is empty', async () => {
    const { registerChannelAdapter, initChannelAdapters } = await import('./channel-registry.js');
    const factory = vi.fn(() => null);
    registerChannelAdapter('unselected-test-channel', { factory });

    const result = await initChannelAdapters(() => {
      throw new Error('no adapter is set up');
    }, []);

    expect(result).toEqual({ started: [], skipped: [], failed: [] });
    expect(factory).not.toHaveBeenCalled();
  });
});

describe('channel + router integration', () => {
  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    const { initTestDb, runMigrations, createAgentGroup, createMessagingGroup, createMessagingGroupAgent } =
      await import('../db/index.js');
    const db = initTestDb();
    runMigrations(db);

    createAgentGroup({
      id: 'ag-1',
      name: 'Test Agent',
      folder: 'test-agent',
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-1',
      channel_type: 'mock',
      platform_id: 'chan-100',
      name: 'Test Channel',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    createMessagingGroupAgent({
      id: 'mga-1',
      messaging_group_id: 'mg-1',
      agent_group_id: 'ag-1',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 0,
      created_at: now(),
    });
  });

  afterEach(async () => {
    const { closeDb } = await import('../db/index.js');
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('should route inbound message from adapter to session DB', async () => {
    const { routeInbound } = await import('../../core/router.js');
    const { findSession } = await import('../db/sessions.js');
    const { inboundDbPath } = await import('../../core/session/session-manager.js');

    const inboundContent = { sender: 'TestUser', senderId: 'u1', text: 'Hello from adapter', isFromMe: false };

    await routeInbound({
      channelType: 'mock',
      platformId: 'chan-100',
      threadId: null,
      message: {
        id: 'msg-adapter-1',
        kind: 'chat',
        content: JSON.stringify(inboundContent),
        timestamp: now(),
      },
    });

    const session = findSession('mg-1', null);
    expect(session).toBeDefined();

    const dbPath = inboundDbPath('ag-1', session!.id);
    const db = new Database(dbPath);
    const rows = db.prepare('SELECT * FROM messages_in').all() as Array<{ id: string; content: string }>;
    db.close();

    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].content).text).toBe('Hello from adapter');
  });

  it('should deliver outbound message through delivery adapter bridge', async () => {
    const { setDeliveryAdapter } = await import('../../core/delivery/delivery.js');
    const { getChannelAdapter, registerChannelAdapter, initChannelAdapters } = await import('./channel-registry.js');

    const mockAdapter = createMockAdapter('mock');
    registerChannelAdapter('mock-delivery', {
      factory: () => mockAdapter,
    });

    await initChannelAdapters(() => ({
      conversations: [],
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    }));

    setDeliveryAdapter({
      async deliver(channelType, platformId, threadId, kind, content) {
        const adapter = getChannelAdapter(channelType);
        if (!adapter) return undefined;
        return adapter.deliver(platformId, threadId, { kind, content: JSON.parse(content) });
      },
    });

    const adapter = getChannelAdapter('mock');
    if (adapter) {
      await adapter.deliver('chan-100', null, { kind: 'chat', content: { text: 'Agent response' } });
    }

    expect(mockAdapter.delivered).toHaveLength(1);
    expect((mockAdapter.delivered[0].content as { text: string }).text).toBe('Agent response');
  });
});

describe('channel registry two-phase lifecycle', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('closes every inbound entry point before waiting for a slow adapter', async () => {
    const { registerChannelAdapter, initChannelAdapters, stopAcceptingChannelAdapters, teardownChannelAdapters } =
      await import('./channel-registry.js');
    let releaseSlow!: () => void;
    const slowPromise = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const slowStop = vi.fn(() => slowPromise);
    const fastStop = vi.fn();
    const makeAdapter = (name: string, stopAccepting: () => void | Promise<void>): ChannelAdapter => ({
      name,
      channelType: name,
      supportsThreads: false,
      setup: vi.fn().mockResolvedValue(undefined),
      stopAccepting,
      teardown: vi.fn().mockResolvedValue(undefined),
      isConnected: () => true,
      deliver: vi.fn().mockResolvedValue(undefined),
    });
    registerChannelAdapter('lifecycle-slow-stop', {
      factory: () => makeAdapter('lifecycle-slow-stop', slowStop),
    });
    registerChannelAdapter('lifecycle-fast-stop', {
      factory: () => makeAdapter('lifecycle-fast-stop', fastStop),
    });
    await initChannelAdapters(() => ({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    }));

    const stopping = stopAcceptingChannelAdapters();
    await Promise.resolve();
    expect(slowStop).toHaveBeenCalledOnce();
    expect(fastStop).toHaveBeenCalledOnce();

    releaseSlow();
    await stopping;
    await teardownChannelAdapters();
  });

  it('keeps an adapter available for outbound delivery after inbound admission stops', async () => {
    const {
      registerChannelAdapter,
      initChannelAdapters,
      stopAcceptingChannelAdapters,
      teardownChannelAdapters,
      getChannelAdapter,
    } = await import('./channel-registry.js');
    const stopAccepting = vi.fn();
    const teardown = vi.fn();
    const deliver = vi.fn().mockResolvedValue('platform-1');

    registerChannelAdapter('lifecycle-channel', {
      factory: () => ({
        name: 'lifecycle-channel',
        channelType: 'lifecycle-channel',
        supportsThreads: false,
        setup: vi.fn().mockResolvedValue(undefined),
        stopAccepting,
        teardown,
        isConnected: () => true,
        deliver,
      }),
    });

    const result = await initChannelAdapters(() => ({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    }));
    expect(result.started).toContain('lifecycle-channel');

    await stopAcceptingChannelAdapters();
    const drainingAdapter = getChannelAdapter('lifecycle-channel');
    expect(drainingAdapter).toBeDefined();
    await expect(
      drainingAdapter!.deliver('destination', null, { kind: 'chat', content: { text: 'final row' } }),
    ).resolves.toBe('platform-1');
    expect(deliver).toHaveBeenCalledOnce();

    await teardownChannelAdapters();
    expect(teardown).toHaveBeenCalledOnce();
    expect(getChannelAdapter('lifecycle-channel')).toBeUndefined();
  });

  it('reports skipped and failed adapters and cleans resources from a partial setup', async () => {
    const { registerChannelAdapter, initChannelAdapters, getChannelAdapter, teardownChannelAdapters } =
      await import('./channel-registry.js');
    const stopAccepting = vi.fn();
    const teardown = vi.fn();

    registerChannelAdapter('lifecycle-skipped', { factory: () => null });
    registerChannelAdapter('lifecycle-partial-failure', {
      factory: () => ({
        name: 'lifecycle-partial-failure',
        channelType: 'lifecycle-partial-failure',
        supportsThreads: false,
        setup: vi.fn().mockRejectedValue(new Error('failed after binding ingress')),
        stopAccepting,
        teardown,
        isConnected: () => false,
        deliver: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const result = await initChannelAdapters(() => ({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    }));

    expect(result.skipped).toContain('lifecycle-skipped');
    expect(result.failed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ channel: 'lifecycle-partial-failure', error: expect.any(Error) }),
      ]),
    );
    expect(stopAccepting).toHaveBeenCalledOnce();
    expect(teardown).toHaveBeenCalledOnce();
    expect(getChannelAdapter('lifecycle-partial-failure')).toBeUndefined();
    await teardownChannelAdapters();
  });

  it('aborts startup and retries cleanup when a partially started adapter cannot be cleaned', async () => {
    const { registerChannelAdapter, initChannelAdapters, getChannelAdapter, teardownChannelAdapters } =
      await import('./channel-registry.js');
    const setupError = new Error('failed after binding leaking ingress');
    const cleanupError = new Error('first teardown could not release leaking ingress');
    const healthyStopAccepting = vi.fn();
    const healthyTeardown = vi.fn().mockResolvedValue(undefined);
    const leakingStopAccepting = vi.fn();
    const leakingTeardown = vi.fn().mockRejectedValueOnce(cleanupError).mockResolvedValueOnce(undefined);

    registerChannelAdapter('lifecycle-healthy-before-leak', {
      factory: () => ({
        name: 'lifecycle-healthy-before-leak',
        channelType: 'lifecycle-healthy-before-leak',
        supportsThreads: false,
        setup: vi.fn().mockResolvedValue(undefined),
        stopAccepting: healthyStopAccepting,
        teardown: healthyTeardown,
        isConnected: () => true,
        deliver: vi.fn().mockResolvedValue(undefined),
      }),
    });
    registerChannelAdapter('lifecycle-partial-cleanup-failure', {
      factory: () => ({
        name: 'lifecycle-partial-cleanup-failure',
        channelType: 'lifecycle-partial-cleanup-failure',
        supportsThreads: false,
        setup: vi.fn().mockRejectedValue(setupError),
        stopAccepting: leakingStopAccepting,
        teardown: leakingTeardown,
        isConnected: () => false,
        deliver: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const initialization = initChannelAdapters(() => ({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    }));

    await expect(initialization).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof AggregateError && err.errors.includes(setupError) && err.errors.includes(cleanupError),
    );
    expect(getChannelAdapter('lifecycle-healthy-before-leak')).toBeDefined();
    expect(leakingTeardown).toHaveBeenCalledOnce();

    await teardownChannelAdapters();
    expect(healthyStopAccepting).toHaveBeenCalledOnce();
    expect(healthyTeardown).toHaveBeenCalledOnce();
    expect(leakingStopAccepting).toHaveBeenCalledTimes(2);
    expect(leakingTeardown).toHaveBeenCalledTimes(2);
    expect(getChannelAdapter('lifecycle-healthy-before-leak')).toBeUndefined();
  });

  it('cancels retry sleep and cleans an adapter when shutdown starts during setup', async () => {
    const {
      registerChannelAdapter,
      initChannelAdapters,
      stopAcceptingChannelAdapterStarts,
      stopAcceptingChannelAdapters,
      getChannelAdapter,
    } = await import('./channel-registry.js');
    const stopAccepting = vi.fn();
    const teardown = vi.fn();
    const networkError = new Error('temporary network failure');
    networkError.name = 'NetworkError';

    registerChannelAdapter('lifecycle-retrying', {
      factory: () => ({
        name: 'lifecycle-retrying',
        channelType: 'lifecycle-retrying',
        supportsThreads: false,
        setup: vi.fn().mockRejectedValue(networkError),
        stopAccepting,
        teardown,
        isConnected: () => false,
        deliver: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const initialization = initChannelAdapters(() => ({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    }));
    await vi.waitFor(() => expect(teardown).toHaveBeenCalledOnce());

    stopAcceptingChannelAdapterStarts();
    await expect(stopAcceptingChannelAdapters()).resolves.toBeUndefined();
    await expect(initialization).rejects.toThrow('Channel adapter startup stopped');
    expect(stopAccepting).toHaveBeenCalled();
    expect(getChannelAdapter('lifecycle-retrying')).toBeUndefined();
  });

  it('cleans an adapter that finishes setup after shutdown has already started', async () => {
    const {
      registerChannelAdapter,
      initChannelAdapters,
      stopAcceptingChannelAdapterStarts,
      stopAcceptingChannelAdapters,
      getChannelAdapter,
    } = await import('./channel-registry.js');
    let finishSetup!: () => void;
    const setupBlocked = new Promise<void>((resolve) => {
      finishSetup = resolve;
    });
    const stopAccepting = vi.fn();
    const teardown = vi.fn();
    const setup = vi.fn(() => setupBlocked);

    registerChannelAdapter('lifecycle-late-setup', {
      factory: () => ({
        name: 'lifecycle-late-setup',
        channelType: 'lifecycle-late-setup',
        supportsThreads: false,
        setup,
        stopAccepting,
        teardown,
        isConnected: () => false,
        deliver: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const initialization = initChannelAdapters(() => ({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    }));
    await vi.waitFor(() => expect(setup).toHaveBeenCalledOnce());
    stopAcceptingChannelAdapterStarts();
    const stopping = stopAcceptingChannelAdapters();
    expect(stopAccepting).toHaveBeenCalledOnce();

    finishSetup();
    await expect(stopping).resolves.toBeUndefined();
    await expect(initialization).rejects.toThrow('Channel adapter startup stopped');
    expect(teardown).toHaveBeenCalledOnce();
    expect(getChannelAdapter('lifecycle-late-setup')).toBeUndefined();
  });

  it('reports a late setup cleanup failure while still stopping unrelated adapters', async () => {
    const {
      registerChannelAdapter,
      initChannelAdapters,
      stopAcceptingChannelAdapterStarts,
      stopAcceptingChannelAdapters,
      teardownChannelAdapters,
    } = await import('./channel-registry.js');
    let finishSetup!: () => void;
    const setupBlocked = new Promise<void>((resolve) => {
      finishSetup = resolve;
    });
    const cleanupError = new Error('late adapter teardown failed');
    const lateSetup = vi.fn(() => setupBlocked);
    const lateStopAccepting = vi.fn();
    const lateTeardown = vi.fn().mockRejectedValue(cleanupError);
    const healthyStopAccepting = vi.fn();
    const healthyTeardown = vi.fn().mockResolvedValue(undefined);

    registerChannelAdapter('lifecycle-healthy-before-late', {
      factory: () => ({
        name: 'lifecycle-healthy-before-late',
        channelType: 'lifecycle-healthy-before-late',
        supportsThreads: false,
        setup: vi.fn().mockResolvedValue(undefined),
        stopAccepting: healthyStopAccepting,
        teardown: healthyTeardown,
        isConnected: () => true,
        deliver: vi.fn().mockResolvedValue(undefined),
      }),
    });
    registerChannelAdapter('lifecycle-late-cleanup-failure', {
      factory: () => ({
        name: 'lifecycle-late-cleanup-failure',
        channelType: 'lifecycle-late-cleanup-failure',
        supportsThreads: false,
        setup: lateSetup,
        stopAccepting: lateStopAccepting,
        teardown: lateTeardown,
        isConnected: () => false,
        deliver: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const initialization = initChannelAdapters(() => ({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    }));
    const initializationOutcome = initialization.then(
      () => ({ status: 'fulfilled' as const, reason: undefined }),
      (reason: unknown) => ({ status: 'rejected' as const, reason }),
    );
    await vi.waitFor(() => expect(lateSetup).toHaveBeenCalledOnce());

    stopAcceptingChannelAdapterStarts();
    const stopping = stopAcceptingChannelAdapters();
    expect(healthyStopAccepting).toHaveBeenCalledOnce();
    expect(lateStopAccepting).toHaveBeenCalledOnce();

    finishSetup();
    await expect(stopping).rejects.toBeInstanceOf(AggregateError);
    const initResult = await initializationOutcome;
    expect(initResult.status).toBe('rejected');
    expect(initResult.reason).toBeInstanceOf(AggregateError);
    expect((initResult.reason as AggregateError).errors).toEqual(expect.arrayContaining([cleanupError]));
    expect(lateTeardown).toHaveBeenCalledOnce();

    await expect(teardownChannelAdapters()).rejects.toBeInstanceOf(AggregateError);
    expect(healthyTeardown).toHaveBeenCalledOnce();
    expect(lateTeardown).toHaveBeenCalledTimes(2);
  });

  it('tears down every adapter even when one ingress stop rejects', async () => {
    const { registerChannelAdapter, initChannelAdapters, teardownChannelAdapters, getChannelAdapter } =
      await import('./channel-registry.js');
    const stopError = new Error('ingress stop failed');
    const failingTeardown = vi.fn().mockResolvedValue(undefined);
    const healthyTeardown = vi.fn().mockResolvedValue(undefined);
    const makeAdapter = (
      name: string,
      stopAccepting: () => void | Promise<void>,
      teardown: () => Promise<void>,
    ): ChannelAdapter => ({
      name,
      channelType: name,
      supportsThreads: false,
      setup: vi.fn().mockResolvedValue(undefined),
      stopAccepting,
      teardown,
      isConnected: () => true,
      deliver: vi.fn().mockResolvedValue(undefined),
    });
    registerChannelAdapter('lifecycle-stop-failure', {
      factory: () => makeAdapter('lifecycle-stop-failure', () => Promise.reject(stopError), failingTeardown),
    });
    registerChannelAdapter('lifecycle-stop-healthy', {
      factory: () => makeAdapter('lifecycle-stop-healthy', () => undefined, healthyTeardown),
    });
    await initChannelAdapters(() => ({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    }));

    await expect(teardownChannelAdapters()).rejects.toMatchObject({
      name: 'AggregateError',
      errors: expect.arrayContaining([expect.any(AggregateError)]),
    });
    expect(failingTeardown).toHaveBeenCalledOnce();
    expect(healthyTeardown).toHaveBeenCalledOnce();
    expect(getChannelAdapter('lifecycle-stop-failure')).toBeUndefined();
    expect(getChannelAdapter('lifecycle-stop-healthy')).toBeUndefined();
  });
});

describe('channel registry test lifecycle boundary', { concurrent: false }, () => {
  let channelRegistry: typeof import('./channel-registry.js');

  beforeAll(async () => {
    vi.resetModules();
    channelRegistry = await import('./channel-registry.js');
  });

  afterAll(() => {
    channelRegistry.resetChannelRegistryForTest();
  });

  it('keeps start admission closed after production teardown', async () => {
    channelRegistry.registerChannelAdapter('before-test-reset', {
      factory: () => createMockAdapter('before-test-reset'),
    });
    await channelRegistry.initChannelAdapters(() => ({
      conversations: [],
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    }));
    expect(() => channelRegistry.resetChannelRegistryForTest()).toThrow('tear them down first');
    await channelRegistry.teardownChannelAdapters();

    await expect(
      channelRegistry.initChannelAdapters(() => ({
        conversations: [],
        onInbound: () => {},
        onInboundEvent: () => {},
        onMetadata: () => {},
        onAction: () => 'acknowledge',
      })),
    ).rejects.toThrow('Channel adapter startup stopped');
  });

  it('starts a fresh lifecycle only after the explicit test reset', async () => {
    channelRegistry.resetChannelRegistryForTest();
    channelRegistry.registerChannelAdapter('after-test-reset', {
      factory: () => createMockAdapter('after-test-reset'),
    });

    await expect(
      channelRegistry.initChannelAdapters(() => ({
        conversations: [],
        onInbound: () => {},
        onInboundEvent: () => {},
        onMetadata: () => {},
        onAction: () => 'acknowledge',
      })),
    ).resolves.toMatchObject({ started: ['after-test-reset'] });
    await channelRegistry.teardownChannelAdapters();
  });
});
