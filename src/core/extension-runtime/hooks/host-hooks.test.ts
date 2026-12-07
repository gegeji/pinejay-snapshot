import { describe, expect, it, vi } from 'vitest';

import { defineHostExtension, type HostExtensionEvent } from '../../../shared/contracts/host-extension.js';
import type { HostExtensionCapabilities } from '../../../shared/contracts/host-capabilities.js';
import {
  HOST_HOOK_SPECS,
  type ChannelSendPlan,
  type InboundContent,
  type WakeObservation,
} from '../../../shared/contracts/host-hooks.js';
import { createHookBoundary, type HookBoundary } from '../handler-boundary.js';
import { claimingInboundPolicy, installExtensionChannels } from '../../../shared/channels/channel-registry.js';
import { runChannelSendMethods } from './channels.js';
import { runBeforeWakeHooks, runInboundHooks, runWakeObservers } from './host-hooks.js';
import { composeHostExtensions } from '../compose.js';
import { builtInHostExtensions } from '../../../extensions/index.js';

const never = () => new Promise<never>(() => undefined);

function compose(...extensions: ReturnType<typeof defineHostExtension>[]) {
  const events: HostExtensionEvent[] = [];
  const record = (event: HostExtensionEvent) => {
    events.push(event);
    return `e${events.length}`;
  };
  const runtime = composeHostExtensions(extensions, { recordEvent: record, capabilities: fakeCapabilities() });
  return { runtime, events, boundary: createHookBoundary({ record }) };
}

function fakeCapabilities(): HostExtensionCapabilities {
  const fn = () => vi.fn() as never;
  return {
    board: { markDirty: fn() },
    containers: { buildGroupImage: fn(), restartGroup: fn(), restartSession: fn() },
    render: { rasterize: fn() },
    models: { structuredTurn: fn() },
    agent: {
      runTask: fn(),
      stopTask: fn(),
      cancelTask: fn(),
      pauseTask: fn(),
      resumeTask: fn(),
      updateTask: fn(),
      retireTaskSeries: fn(),
      retireSeriesOutsideBackend: fn(),
      reviseTask: fn(),
      initGroupFolder: fn(),
      notify: fn(),
      wake: fn(),
      settlePendingMessages: fn(),
    },
    messages: { send: fn(), receipt: fn(), cancel: fn(), queued: fn(), userDmRoute: fn(), editReplyMarkup: fn() },
    logicalChannels: { injectInbound: fn() },
    sessions: {
      resolve: fn(),
      refreshRouting: fn(),
      replaceDestinations: fn(),
      proposeSuggestedJob: fn(),
      acceptSuggestedJob: fn(),
      dismissSuggestedJob: fn(),
      query: {
        listTasks: fn(),
        firstLiveTaskInRuns: fn(),
        latestSenderUserId: fn(),
        replyRoute: fn(),
        inboundStatus: fn(),
        peerOriginSession: fn(),
        chatTurns: fn(),
        processingTasks: fn(),
        processingClaimIds: fn(),
        replyCount: fn(),
        replies: fn(),
        proactiveSendsSince: fn(),
        inboundTurn: fn(),
        recentChatContents: fn(),
        suggestedJob: fn(),
      },
    },
    state: { dir: fn() },
  };
}

const inboundContext = {
  agentGroupId: 'g',
  sessionId: 's',
  messageId: 'm1',
  source: { channelType: 'telegram', platformId: 'p', threadId: null, messageId: 'm1' },
  attachments: [],
};
const content: InboundContent = { text: 'hi', hints: {}, documents: [] };

describe('capabilities', () => {
  it('leaves undeclared capability namespaces off the api', () => {
    const seen: Record<string, boolean> = {};
    compose(
      defineHostExtension({
        id: 'none',
        setup(api) {
          seen.none = ['agent', 'messages', 'sessions', 'state', 'board', 'render'].some((name) => name in api);
        },
      }),
      defineHostExtension({
        id: 'some',
        capabilities: ['messages'],
        setup(api) {
          seen.messages = typeof api.messages.send === 'function';
          seen.agent = 'agent' in api;
        },
      }),
    );
    expect(seen).toEqual({ none: false, messages: true, agent: false });
  });

  it('publishes each extension declaration and rejects unknown or repeated names', () => {
    const { runtime } = compose(
      defineHostExtension({ id: 'a', capabilities: ['agent', 'board'], setup() {} }),
      defineHostExtension({ id: 'b', setup() {} }),
    );
    expect(runtime.capabilities.get('a')).toEqual(['agent', 'board']);
    expect(runtime.capabilities.get('b')).toEqual([]);
    expect(() => defineHostExtension({ id: 'c', capabilities: ['db' as never], setup() {} })).toThrow(
      'unknown capability db',
    );
    expect(() => defineHostExtension({ id: 'd', capabilities: ['agent', 'agent'], setup() {} })).toThrow('twice');
  });

  it('keeps every built-in extension on the namespaces it declares', () => {
    const runtime = composeHostExtensions(builtInHostExtensions, {
      recordEvent: () => 'e',
      capabilities: fakeCapabilities(),
    });
    for (const extension of builtInHostExtensions) {
      expect(runtime.capabilities.get(extension.id), extension.id).toEqual(extension.capabilities ?? []);
    }
  });
});

describe('built-in channel hooks', () => {
  it('gives the web channel, the send methods and the /ch policy to their extensions', () => {
    const runtime = composeHostExtensions(builtInHostExtensions, {
      recordEvent: () => 'e',
      capabilities: fakeCapabilities(),
    });
    expect(runtime.channelAdapters.some((entry) => entry.extensionId === 'chronicle' && entry.name === 'web')).toBe(
      true,
    );
    expect(
      runtime.channelSendMethods.some((entry) => entry.extensionId === 'tts' && entry.method.name === 'telegram voice'),
    ).toBe(true);
    expect(
      runtime.channelInboundPolicies.some(
        (entry) => entry.extensionId === 'logical-channel-switch' && entry.policy.name === 'wechat /ch',
      ),
    ).toBe(true);
  });
});

describe('hooks with no handlers', () => {
  function idleBoundary() {
    const transform = vi.fn();
    const observe = vi.fn();
    const boundary = { ...createHookBoundary({ record: () => 'e' }), transform, observe } as HookBoundary;
    return { boundary, transform, observe };
  }
  const empty = { inboundHooks: [], beforeWakeHooks: [], wakeObservers: [], channelSendMethods: [] };

  it('returns the inbound content as it came without entering the boundary', async () => {
    const { boundary, transform } = idleBoundary();
    expect(await runInboundHooks(boundary, empty, content, inboundContext)).toBe(content);
    expect(transform).not.toHaveBeenCalled();
  });

  it('adds no wake context without entering the boundary', async () => {
    const { boundary, transform } = idleBoundary();
    const entries = await runBeforeWakeHooks(boundary, empty, {
      agentGroupId: 'g',
      sessionId: 's',
      reason: 'notify',
      messageIds: ['m'],
      target: null,
      claimTurnId: () => null,
    });
    expect(entries).toEqual([]);
    expect(transform).not.toHaveBeenCalled();
  });

  it('observes nothing without entering the boundary', async () => {
    const { boundary, observe } = idleBoundary();
    await expect(
      runWakeObservers(boundary, empty, {
        agentGroupId: 'g',
        sessionId: 's',
        reason: 'notify',
        target: null,
        turnId: null,
        turnIdAssigned: false,
        entries: [],
      }),
    ).resolves.toBeUndefined();
    expect(observe).not.toHaveBeenCalled();
  });

  it('sends the plan unchanged when no send method serves the channel', async () => {
    const { boundary, transform } = idleBoundary();
    const plan: ChannelSendPlan = { method: 'text', kind: 'chat', content: { text: 'hello' }, files: [] };
    const context = {
      agentGroupId: 'g',
      sessionId: 's',
      messageId: 'o1',
      channelType: 'telegram',
      platformId: 'telegram:1',
      threadId: null,
      controlsOnFinalPart: false,
      sendNotice: async () => {},
    };
    expect(await runChannelSendMethods(boundary, empty, plan, context)).toBe(plan);
    expect(transform).not.toHaveBeenCalled();
  });
});

describe('wake observers', () => {
  it('gives every observer the observation in registration order, past a failing one', async () => {
    const seen: string[] = [];
    const { runtime, boundary, events } = compose(
      defineHostExtension({
        id: 'a',
        setup(api) {
          api.on('wake', {
            name: 'broken',
            handle: () => {
              throw new Error('x');
            },
          });
          api.on('wake', { name: 'one', handle: (observation) => void seen.push(`a:${observation.sessionId}`) });
        },
      }),
      defineHostExtension({
        id: 'b',
        setup(api) {
          api.on('wake', { name: 'two', handle: (observation) => void seen.push(`b:${observation.reason}`) });
        },
      }),
    );
    const observation: WakeObservation = {
      agentGroupId: 'g',
      sessionId: 's',
      reason: 'notify',
      target: null,
      turnId: null,
      turnIdAssigned: false,
      entries: [],
    };
    await runWakeObservers(boundary, runtime, observation);
    expect(seen).toEqual(['a:s', 'b:notify']);
    expect(events).toHaveLength(1);
  });
});

describe('inbound hooks', () => {
  it('chains rewrites in extension order and keeps the previous value when one fails', async () => {
    const { runtime, boundary, events } = compose(
      defineHostExtension({
        id: 'first',
        setup(api) {
          api.on('inbound', { name: 'upper', handle: (value) => ({ ...value, text: value.text.toUpperCase() }) });
        },
      }),
      defineHostExtension({
        id: 'broken',
        setup(api) {
          api.on('inbound', {
            name: 'boom',
            handle: () => {
              throw new Error('boom');
            },
          });
        },
      }),
      defineHostExtension({
        id: 'last',
        setup(api) {
          api.on('inbound', {
            name: 'hint',
            handle: (value, context) => ({ ...value, hints: { ...value.hints, seen: context.messageId } }),
          });
        },
      }),
    );
    const result = await runInboundHooks(boundary, runtime, content, inboundContext);
    expect(result).toEqual({ text: 'HI', hints: { seen: 'm1' }, documents: [] });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      severity: 'error',
      sessionId: 's',
      agentGroupId: 'g',
      causationId: 'm1',
      detail: {
        kind: 'extension.handler-failed',
        componentId: 'broken',
        hook: 'inbound',
        category: 'transform',
        reason: 'error',
        gated: false,
      },
    });
  });

  it('drops a rewrite that outlasts its bound and records a timeout', async () => {
    const { runtime, boundary, events } = compose(
      defineHostExtension({
        id: 'slow',
        setup(api) {
          api.on('inbound', { name: 'slow', timeoutMs: 10, handle: () => never() });
        },
      }),
    );
    expect(await runInboundHooks(boundary, runtime, content, inboundContext)).toBe(content);
    expect(events[0]?.detail).toMatchObject({ reason: 'timeout', category: 'transform' });
    expect(events[0]?.severity).toBe('warn');
  });

  it('rejects a duplicate hook name within one extension and an unknown event', () => {
    expect(() =>
      compose(
        defineHostExtension({
          id: 'dup',
          setup(api) {
            api.on('inbound', { name: 'x', handle: () => undefined });
            api.on('inbound', { name: 'x', handle: () => undefined });
          },
        }),
      ),
    ).toThrow('Duplicate inbound hook: dup/x');
    expect(() =>
      compose(
        defineHostExtension({
          id: 'odd',
          setup(api) {
            (api.on as (event: string, hook: unknown) => void)('tool_call', { name: 'x', handle: () => undefined });
          },
        }),
      ),
    ).toThrow('Unknown Host hook in odd: tool_call');
  });

  it('records one identical repeated failure once per window', async () => {
    const { runtime, events } = compose(
      defineHostExtension({
        id: 'flaky',
        setup(api) {
          api.on('inbound', {
            name: 'same',
            handle: () => {
              throw new Error('same error');
            },
          });
        },
      }),
    );
    let now = 0;
    const record = (event: HostExtensionEvent) => {
      events.push(event);
      return 'e';
    };
    const boundary = createHookBoundary({ record, dedupeWindowMs: 1000, now: () => now });
    await runInboundHooks(boundary, runtime, content, inboundContext);
    await runInboundHooks(boundary, runtime, content, inboundContext);
    await runInboundHooks(boundary, runtime, content, inboundContext);
    expect(events).toHaveLength(1);
    now = 2000;
    await runInboundHooks(boundary, runtime, content, inboundContext);
    expect(events).toHaveLength(2);
    expect(events[1]?.detail.suppressedSinceLast).toBe(2);
  });
});

describe('before_wake hooks', () => {
  it('collects entries in order and lets later handlers see earlier ones', async () => {
    const { runtime, boundary } = compose(
      defineHostExtension({
        id: 'a',
        setup(api) {
          api.on('before_wake', { name: 'one', handle: () => [{ label: 'a', text: 'from a' }] });
        },
      }),
      defineHostExtension({
        id: 'b',
        setup(api) {
          api.on('before_wake', {
            name: 'two',
            handle: (entries, context) => [{ label: 'b', text: `${entries.length} before, ${context.reason}` }],
          });
          api.on('before_wake', {
            name: 'broken',
            handle: () => {
              throw new Error('x');
            },
          });
        },
      }),
    );
    const entries = await runBeforeWakeHooks(boundary, runtime, {
      agentGroupId: 'g',
      sessionId: 's',
      reason: 'notify',
      messageIds: ['m'],
      target: null,
      claimTurnId: () => null,
    });
    expect(entries).toEqual([
      { label: 'a', text: 'from a' },
      { label: 'b', text: '1 before, notify' },
    ]);
  });
});

describe('channel inbound policies', () => {
  it('lets the first claiming policy for the channel own the event and records a failing step before rethrowing', () => {
    const { runtime, events } = compose(
      defineHostExtension({
        id: 'switch',
        setup(api) {
          api.registerChannelInboundPolicy({
            name: 'ch',
            channelTypes: ['wechat'],
            claims: (event) => event.text.startsWith('/ch'),
            accepts: () => true,
            handle: () => ({ decision: 'handled', reason: 'switched', reply: 'ok' }),
          });
        },
      }),
      defineHostExtension({
        id: 'broken',
        setup(api) {
          api.registerChannelInboundPolicy({
            name: 'boom',
            claims: (event) => event.text === '/boom',
            accepts: () => {
              throw new Error('x');
            },
            handle: () => ({ decision: 'continue' }),
          });
        },
      }),
    );
    installExtensionChannels({ channelAdapters: [], channelInboundPolicies: runtime.channelInboundPolicies });
    const event = {
      channelType: 'wechat',
      platformId: 'wechat:u',
      threadId: null,
      messageId: 'm',
      senderId: 'wechat:u',
      text: '/ch list',
      isGroup: false,
    };

    const owner = claimingInboundPolicy(event);
    expect(owner?.name).toBe('ch');
    expect(owner?.handle(event)).toEqual({ decision: 'handled', reason: 'switched', reply: 'ok' });
    expect(claimingInboundPolicy({ ...event, channelType: 'telegram' })).toBeUndefined();
    expect(claimingInboundPolicy({ ...event, text: 'hello' })).toBeUndefined();

    const broken = claimingInboundPolicy({ ...event, channelType: 'telegram', text: '/boom' });
    expect(() => broken?.accepts({ ...event, text: '/boom' })).toThrow('x');
    expect(events).toEqual([
      expect.objectContaining({
        detail: expect.objectContaining({ kind: 'extension.handler-failed', componentId: 'broken' }),
      }),
    ]);
  });

  it('records a throwing claims check and treats the event as unclaimed, so a later policy can claim it', () => {
    const { runtime, events } = compose(
      defineHostExtension({
        id: 'broken',
        setup(api) {
          api.registerChannelInboundPolicy({
            name: 'boom',
            claims: () => {
              throw new Error('claims broke');
            },
            accepts: () => true,
            handle: () => ({ decision: 'refused', reason: 'never' }),
          });
        },
      }),
      defineHostExtension({
        id: 'switch',
        setup(api) {
          api.registerChannelInboundPolicy({
            name: 'ch',
            claims: (event) => event.text.startsWith('/ch'),
            accepts: () => true,
            handle: () => ({ decision: 'continue' }),
          });
        },
      }),
    );
    installExtensionChannels({ channelAdapters: [], channelInboundPolicies: runtime.channelInboundPolicies });
    const event = {
      channelType: 'wechat',
      platformId: 'wechat:u',
      threadId: null,
      messageId: 'm-claims',
      senderId: 'wechat:u',
      text: 'hello',
      isGroup: false,
    };

    expect(claimingInboundPolicy(event)).toBeUndefined();
    expect(claimingInboundPolicy({ ...event, text: '/ch list' })?.name).toBe('ch');
    expect(events).toEqual([
      expect.objectContaining({
        causationId: 'm-claims',
        detail: expect.objectContaining({
          kind: 'extension.handler-failed',
          componentId: 'broken',
          hook: 'channel-inbound-policy/boom/claims',
        }),
      }),
      expect.objectContaining({ detail: expect.objectContaining({ componentId: 'broken' }) }),
    ]);
  });
});

describe('channel send methods', () => {
  it('rewrites the plan in order for its channels and keeps the plan when a method fails', async () => {
    const { runtime, boundary } = compose(
      defineHostExtension({
        id: 'tts',
        setup(api) {
          api.registerChannelSendMethod({
            name: 'voice',
            channelTypes: ['telegram'],
            handle: (plan) => ({
              ...plan,
              method: 'voice',
              kind: 'telegram_voice',
              content: { caption: plan.content.text },
            }),
          });
          api.registerChannelSendMethod({
            name: 'broken',
            handle: () => {
              throw new Error('x');
            },
          });
        },
      }),
    );
    const plan: ChannelSendPlan = { method: 'text', kind: 'chat', content: { text: 'hello' }, files: [] };
    const context = {
      agentGroupId: 'g',
      sessionId: 's',
      messageId: 'o1',
      channelType: 'telegram',
      platformId: 'telegram:1',
      threadId: null,
      controlsOnFinalPart: false,
      sendNotice: async () => {},
    };
    expect(await runChannelSendMethods(boundary, runtime, plan, context)).toEqual({
      method: 'voice',
      kind: 'telegram_voice',
      content: { caption: 'hello' },
      files: [],
    });
    expect(await runChannelSendMethods(boundary, runtime, plan, { ...context, channelType: 'wechat' })).toBe(plan);
  });
});

describe('gate boundary', () => {
  it('records a failing gate handler as gated and denies', async () => {
    const events: HostExtensionEvent[] = [];
    const boundary = createHookBoundary({
      record: (event) => {
        events.push(event);
        return 'e';
      },
    });
    const verdict = await boundary.gate(
      { ...HOST_HOOK_SPECS.router_policy, timeoutMs: 10 },
      [{ extensionId: 'perm', name: 'access', handle: () => never() }],
      undefined,
      { causationId: 'c' },
    );
    expect(verdict.allow).toBe(false);
    expect(events[0]).toMatchObject({ severity: 'error', detail: { gated: true, reason: 'timeout' } });
  });
});

describe('event kinds', () => {
  it('gives each event kind one owner', () => {
    const kind = {
      kind: 'weather.fetch-failed',
      description: 'Weather source failed',
      recovery: { expireAfterDays: 7, nextStep: 'Check the source.' },
    };
    const { runtime } = compose(
      defineHostExtension({
        id: 'weather',
        setup(api) {
          api.registerEventKinds([kind]);
        },
      }),
    );
    expect(runtime.eventKinds).toEqual([{ extensionId: 'weather', kind }]);
    expect(() =>
      compose(
        defineHostExtension({
          id: 'a',
          setup(api) {
            api.registerEventKinds([kind]);
          },
        }),
        defineHostExtension({
          id: 'b',
          setup(api) {
            api.registerEventKinds([kind]);
          },
        }),
      ),
    ).toThrow('Duplicate event kind: weather.fetch-failed');
  });
});

describe('transcript record adapters', () => {
  const adapter = (provider: string, recordTypes: string[]) => ({
    provider,
    recordTypes,
    adapt: () => ({ type: 'model_request_message' as const, hash: null, role: null, text: '', data: {} }),
  });

  it('keeps each provider and record type with one adapter', () => {
    const { runtime } = compose(
      defineHostExtension({
        id: 'reader',
        setup(api) {
          api.registerTranscriptRecordAdapter(adapter('claude', ['one', 'two']));
          api.registerTranscriptRecordAdapter(adapter('codex', ['one']));
        },
      }),
    );
    expect(runtime.transcriptRecordAdapters.map((entry) => entry.adapter.provider)).toEqual(['claude', 'codex']);
    expect(() =>
      compose(
        defineHostExtension({
          id: 'a',
          setup(api) {
            api.registerTranscriptRecordAdapter(adapter('claude', ['one']));
          },
        }),
        defineHostExtension({
          id: 'b',
          setup(api) {
            api.registerTranscriptRecordAdapter(adapter('claude', ['two', 'one']));
          },
        }),
      ),
    ).toThrow('Duplicate transcript record adapter: claude/one');
    expect(() =>
      compose(
        defineHostExtension({
          id: 'c',
          setup(api) {
            api.registerTranscriptRecordAdapter(adapter('claude', ['same', 'same']));
          },
        }),
      ),
    ).toThrow('Duplicate transcript record adapter: claude/same');
  });

  it('refuses an adapter with no provider or record types', () => {
    for (const bad of [adapter('', ['one']), adapter('claude', [])]) {
      expect(() =>
        compose(
          defineHostExtension({
            id: 'bad',
            setup(api) {
              api.registerTranscriptRecordAdapter(bad);
            },
          }),
        ),
      ).toThrow();
    }
  });
});

describe('replay declarations', () => {
  it('defaults delivery actions, outbound kinds and channel outbound kinds to never and keeps safe', () => {
    const { runtime } = compose(
      defineHostExtension({
        id: 'effects',
        setup(api) {
          api.addDeliveryActions({
            componentId: 'effects',
            actions: [
              { action: 'plain', handler: async () => undefined },
              { action: 'idempotent', handler: async () => undefined, replay: 'safe' },
            ],
          });
          api.registerOutboundKind({ kind: 'settled', handle: async () => undefined });
          api.registerChannelOutboundKind({
            kind: 'rendered',
            replay: 'safe',
            render: async () => ({ text: '', files: [] }),
          });
        },
      }),
    );
    expect(runtime.deliveryActions[0]?.actions.map((action) => [action.action, action.replay])).toEqual([
      ['plain', 'never'],
      ['idempotent', 'safe'],
    ]);
    expect(runtime.outboundKinds[0]?.handler.replay).toBe('never');
    expect(runtime.channelOutboundKinds[0]?.kind.replay).toBe('safe');
  });
});
