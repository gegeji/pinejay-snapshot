import fs from 'node:fs';

import { describe, expect, it, vi } from 'vitest';
import { defineHostExtension } from '../shared/contracts/host-extension.js';
import { ExtensionFailure } from '../shared/contracts/shared/failure.js';
import { scopeContainerServiceBearer } from '../shared/contracts/host-service.js';
import { composeHostExtensions } from '../core/extension-runtime/compose.js';
import { builtInHostExtensions } from './index.js';
import { cliSocketHostService } from '../core/cli/index.js';
import { invokeExtensionHandlers } from '../core/extension-runtime/handler-boundary.js';

describe('Host extension composition', () => {
  it('wraps session evidence readers in the extension boundary and reports failures to the caller', () => {
    const recordEvent = vi.fn(() => 'event');
    const runtime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'evidence',
          setup(api) {
            api.registerSessionEvidenceReader({
              name: 'broken',
              read: () => {
                throw new Error('read failed');
              },
            });
          },
        }),
      ],
      { recordEvent },
    );
    expect(() => runtime.sessionEvidenceReaders[0].read('session', ['host-turn'])).toThrow('read failed');
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session',
        detail: expect.objectContaining({ componentId: 'evidence', hook: 'session-evidence/broken' }),
      }),
    );
  });
  it('registers feature-owned contributions in all existing contracts', () => {
    const runtime = composeHostExtensions(builtInHostExtensions);
    expect(runtime.extensions).toEqual(builtInHostExtensions);
    expect(runtime.approvalActions.length).toBeGreaterThan(0);
    expect(runtime.deliveryActions.length).toBeGreaterThan(0);
    expect(runtime.responseHandlers.length).toBeGreaterThan(0);
    expect(runtime.routerExtensions.length).toBeGreaterThan(0);
    expect(runtime.routerPolicies.length).toBeGreaterThan(0);
    expect(runtime.sweepPhases.length).toBeGreaterThan(0);
  });

  it('fails for a duplicate or invalid extension', () => {
    expect(() => composeHostExtensions([...builtInHostExtensions, builtInHostExtensions[0]])).toThrow(
      /Duplicate Host extension/,
    );
    expect(() => composeHostExtensions([{ id: 'broken' } as never])).toThrow(/Invalid Host extension at 0/);
  });

  it('accepts a subset of the extensions in another order, with no order table to agree with', () => {
    const independent = builtInHostExtensions.filter((extension) => !extension.dependsOn?.length);
    const subset = [independent[1], independent[0]];
    const runtime = composeHostExtensions(subset);
    expect(runtime.extensions.map((extension) => extension.id)).toEqual(subset.map((extension) => extension.id));
  });

  it("runs setups in list order and keeps each extension's registrations in setup order", () => {
    const order: string[] = [];
    const extension = (id: string, commands: string[]) =>
      defineHostExtension({
        id,
        setup(api) {
          order.push(id);
          for (const name of commands) api.registerCommand({ name, adminOnly: false, handle: () => undefined });
        },
      });
    const runtime = composeHostExtensions([extension('second', ['/z', '/y']), extension('first', ['/x'])], {
      recordEvent: () => 'e',
    });
    expect(order).toEqual(['second', 'first']);
    expect(runtime.commands.map((entry) => `${entry.extensionId}${entry.command.name}`)).toEqual([
      'second/z',
      'second/y',
      'first/x',
    ]);
  });

  it('keeps the list file to imports and the list', () => {
    const source = fs.readFileSync('src/extensions/index.ts', 'utf8');
    expect(source).not.toContain('setup(');
    expect(source).not.toContain('defineHostExtension(');
  });

  it('passes explicit context to the event API', () => {
    const recordEvent = vi.fn(() => 'event-1');
    composeHostExtensions(
      [
        defineHostExtension({
          id: 'probe',
          setup(api) {
            api.events.record(
              { turnId: 'turn-1', taskId: 'task-1' },
              {
                severity: 'info',
                summary: 'probe',
                detail: {
                  kind: 'extension.handler-failed',
                  componentId: 'probe',
                  hook: 'input',
                  failureClass: 'input',
                  error: 'bad input',
                  gated: false,
                },
              },
            );
          },
        }),
      ],
      { recordEvent },
    );
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 'task-1',
        causationId: 'task-1',
        detail: expect.objectContaining({ componentId: 'probe' }),
      }),
    );
  });

  it('counts a failed interceptor as not handled and records it with the extension id', async () => {
    const recordEvent = vi.fn(() => 'event-1');
    const runtime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'bad',
          setup(api) {
            api.addRouterExtensions({
              componentId: 'bad',
              interceptors: [
                {
                  name: 'claim',
                  intercept: async () => {
                    throw Error('broken interceptor');
                  },
                },
              ],
            });
          },
        }),
      ],
      { recordEvent },
    );
    const ctx = {
      event: { message: { id: 'message-1' } },
      session: { id: 'session-1' },
      agentGroup: { id: 'group-1' },
    } as never;
    expect(await runtime.routerExtensions[0].interceptors?.[0].intercept(ctx)).toEqual({ handled: false });
    expect(recordEvent).toHaveBeenCalledTimes(1);
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        causationId: 'message-1',
        detail: expect.objectContaining({
          kind: 'extension.handler-failed',
          componentId: 'bad',
          hook: 'inbound/claim',
          gated: false,
        }),
      }),
    );
  });
});

describe('extension handler boundary', () => {
  it('records component and causal ID, then continues other handlers', async () => {
    const record = vi.fn(() => 'event-1');
    const next = vi.fn(() => 'ok');
    const result = await invokeExtensionHandlers(
      [
        {
          extensionId: 'bad',
          hook: 'input',
          handle: () => {
            throw new ExtensionFailure('input', 'bad', 'Invalid input');
          },
        },
        { extensionId: 'good', hook: 'input', handle: next },
      ],
      { turnId: 'turn-1' },
      false,
      record,
    );
    expect(result).toEqual({ values: ['ok'], rejected: false });
    expect(next).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: 'info',
        causationId: 'turn-1',
        detail: expect.objectContaining({ componentId: 'bad', failureClass: 'input', gated: false }),
      }),
    );
  });

  it('rejects a failed gate while allowing remaining callbacks to run', async () => {
    const next = vi.fn(() => 'ok');
    const result = await invokeExtensionHandlers(
      [
        {
          extensionId: 'gate',
          hook: 'admission',
          handle: () => {
            throw Error('broken');
          },
        },
        { extensionId: 'other', hook: 'admission', handle: next },
      ],
      { taskId: 'task-2' },
      true,
      vi.fn(() => 'event-2'),
    );
    expect(result.rejected).toBe(true);
    expect(next).toHaveBeenCalledOnce();
  });
});

describe('Host extension service and capability registrations', () => {
  const listener = () => () => undefined;

  it('collects services, container services, outbound kinds, sweep jobs and board routes with their extension id', async () => {
    const recordEvent = vi.fn(() => 'event-1');
    const runtime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'probe',
          setup(api) {
            api.registerService({ name: 'svc', phase: 'background', failure: 'degrade', start: () => undefined });
            api.registerContainerService({
              name: 'probe',
              pathPrefix: '/probe',
              urlEnv: 'NANOCLAW_HOST_PROBE_URL',
              bearerEnv: 'NANOCLAW_PROBE_BEARER',
              createHandler: listener,
            });
            api.registerOutboundKind({
              kind: 'probe_command',
              handle: async () => {
                throw new Error('handler broke');
              },
            });
            api.registerSweepJob({ name: 'job', failureLabel: 'probe job failed', run: () => undefined });
            api.registerBoardRoute({
              name: 'route',
              pathPrefix: '/api/probe',
              endpoints: [{ method: 'GET', path: '/api/probe', access: 'read', purpose: 'Probe.' }],
              handle: async () => true,
            });
          },
        }),
      ],
      { recordEvent },
    );
    expect(runtime.services.map((entry) => [entry.extensionId, entry.service.name])).toEqual([['probe', 'svc']]);
    expect(runtime.containerServices[0]).toMatchObject({ extensionId: 'probe', service: { pathPrefix: '/probe' } });
    expect(runtime.sweepJobs[0]).toMatchObject({ extensionId: 'probe', job: { name: 'job' } });
    expect(runtime.boardRoutes[0]).toMatchObject({ extensionId: 'probe', route: { pathPrefix: '/api/probe' } });
    await expect(
      runtime.outboundKinds[0].handler.handle(
        { id: 'msg-1', kind: 'probe_command', content: '{}' },
        {
          agentGroupId: 'g',
          sessionId: 's',
          attempts: 0,
          scheduleRetry: async () => ({ attempts: 1, nextAttemptAt: new Date().toISOString() }),
        },
        async (fn) => fn({} as never),
      ),
    ).rejects.toThrow('handler broke');
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        causationId: 'msg-1',
        detail: expect.objectContaining({ componentId: 'probe', hook: 'outbound-kind/probe_command' }),
      }),
    );
  });

  it("lets a group-scoped container service see only its own groups' bearers", () => {
    const service = { name: 's', pathPrefix: '/a', urlEnv: 'A_URL', agentGroupIds: ['g1'], createHandler: listener };
    const resolve = (bearer: string) => ({ agentGroupId: bearer, sessionId: `sess-${bearer}` });
    const scoped = scopeContainerServiceBearer(service, resolve);
    expect(scoped('g1')).toEqual({ agentGroupId: 'g1', sessionId: 'sess-g1' });
    expect(scoped('g2')).toBeNull();
    expect(scopeContainerServiceBearer({ ...service, agentGroupIds: undefined }, resolve)('g2')).toEqual({
      agentGroupId: 'g2',
      sessionId: 'sess-g2',
    });

    let seen: ((bearer: string) => unknown) | undefined;
    const runtime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'scoped',
          setup: (api) =>
            api.registerContainerService({
              ...service,
              createHandler: (deps) => {
                seen = deps.resolveBearerIdentity;
                return () => undefined;
              },
            }),
        }),
      ],
      { recordEvent: () => 'e' },
    );
    runtime.containerServices[0]!.service.createHandler({ resolveBearerIdentity: resolve });
    expect(seen?.('g1')).toEqual({ agentGroupId: 'g1', sessionId: 'sess-g1' });
    expect(seen?.('g2')).toBeNull();
  });

  it('rejects duplicate routes, environment variables, kinds and service names', () => {
    const compose = (setup: Parameters<typeof defineHostExtension>[0]['setup']) =>
      composeHostExtensions([defineHostExtension({ id: 'dup', setup })], { recordEvent: () => 'e' });
    const service = { name: 's', pathPrefix: '/a', urlEnv: 'A_URL', createHandler: listener };
    expect(() =>
      compose((api) => {
        api.registerContainerService(service);
        api.registerContainerService({ ...service, name: 't', urlEnv: 'B_URL' });
      }),
    ).toThrow(/Duplicate container service route: \/a/);
    expect(() =>
      compose((api) => {
        api.registerContainerService({ ...service, bearerEnv: 'SHARED' });
        api.registerContainerService({ ...service, name: 't', pathPrefix: '/b', urlEnv: 'SHARED' });
      }),
    ).toThrow(/Duplicate container service environment variable: SHARED/);
    expect(() => compose((api) => api.registerContainerService({ ...service, agentGroupIds: [] }))).toThrow(
      /Invalid container service in dup: s/,
    );
    expect(() =>
      compose((api) => {
        api.registerOutboundKind({ kind: 'k', handle: async () => undefined });
        api.registerOutboundKind({ kind: 'k', handle: async () => undefined });
      }),
    ).toThrow(/Duplicate outbound kind: k/);
    expect(() =>
      compose((api) => {
        api.registerService({ name: 'x', phase: 'prepare', failure: 'fail-start', start: () => undefined });
        api.registerService({ name: 'x', phase: 'listen', failure: 'fail-start', start: () => undefined });
      }),
    ).toThrow(/Duplicate Host service: dup\/x/);
    expect(() =>
      compose((api) => {
        api.registerSweepJob({ name: 'j', failureLabel: 'l', run: () => undefined });
        api.registerSweepJob({ name: 'j', failureLabel: 'l', run: () => undefined });
      }),
    ).toThrow(/Duplicate sweep job: dup\/j/);
  });

  it('exposes the capability namespaces on the API', () => {
    const runTask = vi.fn(() => ({ sessionId: 's', taskId: 't', created: true }));
    const capabilities = {
      board: { markDirty: vi.fn() },
      containers: { buildGroupImage: vi.fn(), restartGroup: vi.fn(), restartSession: vi.fn() },
      render: { rasterize: vi.fn() },
      models: { structuredTurn: vi.fn() },
      agent: {
        runTask,
        stopTask: () => undefined,
        cancelTask: vi.fn(),
        pauseTask: vi.fn(),
        resumeTask: vi.fn(),
        updateTask: vi.fn(),
        retireTaskSeries: vi.fn(),
        retireSeriesOutsideBackend: vi.fn(),
        reviseTask: vi.fn(),
        initGroupFolder: vi.fn(),
        notify: vi.fn(),
        wake: vi.fn(),
        settlePendingMessages: vi.fn(),
      },
      messages: {
        send: vi.fn(),
        receipt: vi.fn(),
        cancel: vi.fn(),
        queued: vi.fn(),
        userDmRoute: vi.fn(),
        editReplyMarkup: vi.fn(),
      },
      logicalChannels: { injectInbound: vi.fn() },
      sessions: {
        resolve: vi.fn(),
        refreshRouting: vi.fn(),
        replaceDestinations: vi.fn(),
        proposeSuggestedJob: vi.fn(),
        acceptSuggestedJob: vi.fn(),
        dismissSuggestedJob: vi.fn(),
        query: {
          listTasks: vi.fn(),
          firstLiveTaskInRuns: vi.fn(),
          latestSenderUserId: vi.fn(),
          replyRoute: vi.fn(),
          inboundStatus: vi.fn(),
          peerOriginSession: vi.fn(),
          chatTurns: vi.fn(),
          processingTasks: vi.fn(),
          processingClaimIds: vi.fn(),
          replyCount: vi.fn(),
          replies: vi.fn(),
          proactiveSendsSince: vi.fn(),
          inboundTurn: vi.fn(),
          recentChatContents: vi.fn(),
          suggestedJob: vi.fn(),
        },
      },
      state: { dir: vi.fn() },
    };
    composeHostExtensions(
      [
        defineHostExtension({
          id: 'cap',
          capabilities: ['agent', 'messages', 'sessions', 'state', 'board', 'render'],
          setup(api) {
            expect(api.agent.runTask).toBe(runTask);
            expect(typeof api.messages.receipt).toBe('function');
            expect(typeof api.sessions.query.firstLiveTaskInRuns).toBe('function');
            expect(typeof api.state.dir).toBe('function');
            expect(api.board.markDirty).toBe(capabilities.board.markDirty);
            expect(api.render.rasterize).toBe(capabilities.render.rasterize);
            expect(typeof api.sessions.query.inboundStatus).toBe('function');
            expect(api.messages.queued).toBe(capabilities.messages.queued);
            expect(api.sessions.query.replyRoute).toBe(capabilities.sessions.query.replyRoute);
          },
        }),
      ],
      { recordEvent: () => 'e', capabilities },
    );
  });

  it('gives one outbound kind one owner across settled and channel kinds', () => {
    const render = async () => ({ text: 't', files: [] });
    expect(() =>
      composeHostExtensions(
        [
          defineHostExtension({
            id: 'k',
            setup(api) {
              api.registerOutboundKind({ kind: 'x', handle: async () => undefined });
              api.registerChannelOutboundKind({ kind: 'x', render });
            },
          }),
        ],
        { recordEvent: () => 'e' },
      ),
    ).toThrow(/Duplicate outbound kind: x/);
  });

  it('records a failing channel render with the extension id and rethrows for the retry path', async () => {
    const events: Array<{ detail: { kind: string; componentId?: string } }> = [];
    const runtime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'pictures',
          setup(api) {
            api.registerChannelOutboundKind({
              kind: 'picture',
              skipChannelTypes: ['web'],
              render: async () => {
                throw new Error('no image yet');
              },
            });
          },
        }),
      ],
      {
        recordEvent: (event) => {
          events.push(event);
          return 'e';
        },
      },
    );
    const [entry] = runtime.channelOutboundKinds;
    expect(entry.extensionId).toBe('pictures');
    expect(entry.kind.skipChannelTypes).toEqual(['web']);
    await expect(entry.kind.render({}, { agentGroupId: 'g', sessionId: 's', messageId: 'm' })).rejects.toThrow(
      'no image yet',
    );
    expect(events[0]?.detail.componentId).toBe('pictures');
  });

  it('fails board route access predicates closed', () => {
    const runtime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'board',
          setup(api) {
            api.registerBoardRoute({
              name: 'r',
              pathPrefix: '/x/',
              endpoints: [{ method: 'GET', path: '/x/*', access: 'read', purpose: 'Probe.' }],
              handle: async () => true,
              tokenExempt: () => {
                throw new Error('broken');
              },
              publicDenied: () => {
                throw new Error('broken');
              },
            });
          },
        }),
      ],
      { recordEvent: () => 'e' },
    );
    const [{ route }] = runtime.boardRoutes;
    expect(route.tokenExempt?.('GET', '/x/a')).toBe(false);
    expect(route.publicDenied?.('GET', '/x/a')).toBe(true);
  });

  it('collects container mount contributions and lets a failing one stop the spawn', () => {
    const runtime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'mounts',
          setup(api) {
            api.contributeContainerConfig({
              name: 'ok',
              mounts: ({ mounts }) =>
                mounts.some((mount) => mount.containerPath === '/a')
                  ? []
                  : [{ hostPath: '/h', containerPath: '/a', readonly: true }],
            });
            api.contributeContainerConfig({
              name: 'bad',
              mounts: () => {
                throw new Error('cannot prepare');
              },
            });
          },
        }),
      ],
      { recordEvent: () => 'e' },
    );
    const [ok, bad] = runtime.containerConfigs;
    const context = { agentGroupId: 'g', sessionDir: '/s', sharedDataAllowed: true, mounts: [] };
    expect(ok.contribution.mounts?.(context)).toEqual([{ hostPath: '/h', containerPath: '/a', readonly: true }]);
    expect(
      ok.contribution.mounts?.({ ...context, mounts: [{ hostPath: '/x', containerPath: '/a', readonly: true }] }),
    ).toEqual([]);
    expect(() => bad.contribution.mounts?.(context)).toThrow('cannot prepare');
  });

  it('passes prepare, env and trusted tools through and rethrows hook failures after recording them', async () => {
    const recorded: string[] = [];
    const runtime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'container',
          setup(api) {
            api.contributeContainerConfig({
              name: 'ok',
              prepare: () => undefined,
              env: ({ agentGroupId }) => [{ name: 'GROUP_COPY', value: agentGroupId }],
              trustedTimeoutTools: ['long_tool'],
            });
            api.contributeContainerConfig({
              name: 'bad',
              prepare: async () => {
                throw new Error('cannot write');
              },
              env: () => {
                throw new Error('cannot read');
              },
            });
          },
        }),
      ],
      {
        recordEvent: (event) => {
          recorded.push(String(event.detail?.hook ?? event.summary));
          return 'e';
        },
      },
    );
    const [ok, bad] = runtime.containerConfigs;
    const envContext = { agentGroupId: 'g', config: {} as never, sharedDataAllowed: true, hostAddress: 'h' };
    await expect(ok.contribution.prepare?.({ agentGroupId: 'g', sessionId: 's' })).resolves.toBeUndefined();
    expect(ok.contribution.env?.(envContext)).toEqual([{ name: 'GROUP_COPY', value: 'g' }]);
    expect(ok.contribution.trustedTimeoutTools).toEqual(['long_tool']);
    await expect(bad.contribution.prepare?.({ agentGroupId: 'g', sessionId: 's' })).rejects.toThrow('cannot write');
    expect(() => bad.contribution.env?.(envContext)).toThrow('cannot read');
    expect(recorded).toHaveLength(2);
  });

  it('reads settings through the installed reader by default', () => {
    let seen: string | undefined;
    composeHostExtensions(
      [
        defineHostExtension({
          id: 'settings',
          setup(api) {
            seen = api.settings.get('PATH');
          },
        }),
      ],
      { recordEvent: () => 'e' },
    );
    expect(seen).toBe(process.env.PATH);
  });

  it('registers the built-in Host commands and callback prefixes with their owners', () => {
    const runtime = composeHostExtensions(builtInHostExtensions);
    expect(runtime.commands.map((entry) => [entry.extensionId, entry.command.name, entry.command.adminOnly])).toEqual(
      expect.arrayContaining([
        ['development-approvals', '/approval_reason', true],
        ['retrospective', '/review', true],
        ['retrospective', '/curator', true],
      ]),
    );
    expect(runtime.channelCallbacks.map((entry) => [entry.extensionId, entry.callback.prefix])).toEqual(
      expect.arrayContaining([
        ['feeds', 'fr:'],
        ['learning', 'lui:'],
        ['feedback', 'fb:'],
      ]),
    );
  });

  it('collects commands, instruction fragments and channel callbacks, and records their failures', async () => {
    const recordEvent = vi.fn(() => 'event-1');
    const runtime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'hooks',
          setup(api) {
            api.registerCommand({
              name: '/probe',
              adminOnly: true,
              scope: 'messaging-group',
              handle: () => {
                throw new Error('command broke');
              },
            });
            api.contributeInstructionFragment({ name: 'ok', render: (group) => `for ${group.id}` });
            api.contributeInstructionFragment({
              name: 'bad',
              render: () => {
                throw new Error('render broke');
              },
            });
            api.registerChannelCallback({
              prefix: 'pb:',
              handle: async () => {
                throw new Error('callback broke');
              },
            });
          },
        }),
      ],
      { recordEvent },
    );
    const [command] = runtime.commands;
    expect(command).toMatchObject({ extensionId: 'hooks', command: { name: '/probe', adminOnly: true } });
    expect(command.command.scope).toBe('messaging-group');
    await expect(
      Promise.resolve(
        command.command.handle({
          event: { message: { id: 'in-1' } },
          agentGroup: { id: 'g' },
        } as never),
      ),
    ).rejects.toThrow('command broke');
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        causationId: 'in-1',
        detail: expect.objectContaining({ componentId: 'hooks', hook: 'command//probe' }),
      }),
    );

    const [ok, bad] = runtime.instructionFragments;
    expect(ok.contribution.render({ id: 'g1' } as never)).toBe('for g1');
    expect(bad.contribution.render({ id: 'g1' } as never)).toBeNull();
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ detail: expect.objectContaining({ hook: 'instruction-fragment/bad' }) }),
    );

    await expect(runtime.channelCallbacks[0].callback.handle({ callback: { id: 'q-1' } } as never)).rejects.toThrow(
      'callback broke',
    );
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        causationId: 'q-1',
        detail: expect.objectContaining({ hook: 'channel-callback/pb:' }),
      }),
    );
  });

  it('declares the unattended Chronicle and inspection groups as fixed, and no Chronicle chat group', () => {
    const { fixedRuntimeGroupIds } = composeHostExtensions(builtInHostExtensions);
    expect(fixedRuntimeGroupIds).toEqual(
      expect.arrayContaining(['chronicle_compiler', 'chronicle_check_assistant', 'problem_inspector']),
    );
    expect(fixedRuntimeGroupIds).not.toContain('chronicle_agent');
  });

  it('collects the groups whose runtime an extension fixes, and the groups the built-in extensions declare', () => {
    const runtime = composeHostExtensions(
      [
        defineHostExtension({ id: 'a', setup: (api) => api.declareFixedRuntimeGroups(['g1', 'g2']) }),
        defineHostExtension({ id: 'b', setup: (api) => api.declareFixedRuntimeGroups(['g2', 'g3']) }),
      ],
      { recordEvent: () => 'e' },
    );
    expect(runtime.fixedRuntimeGroupIds).toEqual(['g1', 'g2', 'g3']);
  });

  it('rejects duplicate commands, fragments and callback prefixes across extensions', () => {
    const twice = (register: (api: Parameters<Parameters<typeof defineHostExtension>[0]['setup']>[0]) => void) =>
      composeHostExtensions(
        [defineHostExtension({ id: 'a', setup: register }), defineHostExtension({ id: 'b', setup: register })],
        { recordEvent: () => 'e' },
      );
    expect(() => twice((api) => api.registerCommand({ name: '/x', adminOnly: true, handle: () => undefined }))).toThrow(
      /Duplicate Host command: \/x/,
    );
    expect(() => twice((api) => api.contributeInstructionFragment({ name: 'f', render: () => null }))).toThrow(
      /Duplicate instruction fragment: f/,
    );
    expect(() => twice((api) => api.registerChannelCallback({ prefix: 'x:', handle: async () => undefined }))).toThrow(
      /Duplicate channel callback prefix: x:/,
    );
    expect(() =>
      composeHostExtensions(
        [
          defineHostExtension({
            id: 'overlap',
            setup(api) {
              api.registerChannelCallback({ prefix: 'f', handle: async () => undefined });
              api.registerChannelCallback({ prefix: 'fb:', handle: async () => undefined });
            },
          }),
        ],
        { recordEvent: () => 'e' },
      ),
    ).toThrow(/Overlapping channel callback prefix: fb: and f/);
  });
});

it('denies an evidence-only group bearer on generic services even if it knows the URL', () => {
  const resolve = () => ({ agentGroupId: 'inspector', sessionId: 'inspection-session' });
  const service = {
    name: 'generic',
    pathPrefix: '/generic',
    urlEnv: 'GENERIC_URL',
    createHandler: () => () => undefined,
  };
  expect(scopeContainerServiceBearer(service, resolve, () => false)('token')).toBeNull();
  expect(
    scopeContainerServiceBearer({ ...service, agentGroupIds: ['inspector'] }, resolve, () => false)('token'),
  ).toEqual(resolve());
});

describe('Host services moved out of the entry', () => {
  const runtime = composeHostExtensions(builtInHostExtensions);
  const service = (name: string) => {
    const entry = runtime.services.find((item) => `${item.extensionId}/${item.service.name}` === name);
    if (!entry) throw new Error(`missing service ${name}`);
    return entry.service;
  };

  it('stops each service at the step its shutdown branch used to occupy', () => {
    const socket = cliSocketHostService('/tmp/ncl-test-data');
    expect(socket.extensionId).toBe('core');
    expect(socket.service).toMatchObject({ phase: 'ingress', failure: 'fail-start', stopTimeoutMs: 6_000 });
    expect(typeof socket.service.seal).toBe('function');
    expect(runtime.services.some((entry) => entry.service.name === 'command socket')).toBe(false);
    expect(service('video-transcription/job manager')).toMatchObject({
      phase: 'background',
      drain: 'accepted-work',
      stopTimeoutMs: 12_000,
    });
    expect(typeof service('video-transcription/job manager').seal).toBe('function');
    for (const name of [
      'nmem/CLI drift guard',
      'nmem/update notifier',
      'ops-alerts/admin alerts',
      'backup-freshness/freshness check',
      'host-self-probe/listener probe',
    ]) {
      expect(service(name).phase, name).toBe('background');
      expect(service(name).drain, name).toBeUndefined();
    }
  });

  it('keeps the rehearsal exclusions and the probe-target condition', () => {
    const rehearsal = { rehearsal: true };
    const live = { rehearsal: false };
    for (const name of [
      'eudic/export import',
      'nmem/CLI drift guard',
      'nmem/update notifier',
      'backup-freshness/freshness check',
    ]) {
      expect(service(name).enabled?.(rehearsal), name).toBe(false);
      expect(service(name).enabled?.(live), name).toBe(true);
    }
    const probe = service('host-self-probe/listener probe');
    expect(probe.enabled?.({ rehearsal: false, probeTargets: () => [] })).toBe(false);
    expect(
      probe.enabled?.({
        rehearsal: false,
        probeTargets: () => [{ name: 'credential-proxy', host: '127.0.0.1', port: 1 }],
      }),
    ).toBe(true);
  });

  it('arms alert scanning before the vocabulary import, mount repair and other prepare services', () => {
    const prepare = runtime.services
      .filter((entry) => entry.service.phase === 'prepare')
      .map((entry) => `${entry.extensionId}/${entry.service.name}`);
    expect(prepare.slice(0, 3)).toEqual([
      'ops-alerts/scan watermark',
      'eudic/export import',
      'qa-template/knowledge-base mounts',
    ]);
  });

  it('serves the three built-in container bridges through declared container services', () => {
    const routes = runtime.containerServices.map((entry) => [
      entry.extensionId,
      entry.service.pathPrefix,
      entry.service.urlEnv,
      entry.service.bearerEnv,
    ]);
    expect(routes).toEqual(
      expect.arrayContaining([
        [
          'video-transcription',
          '/video-transcription',
          'NANOCLAW_HOST_VIDEO_TRANSCRIPTION_URL',
          'NANOCLAW_VIDEO_TRANSCRIPTION_BEARER',
        ],
        ['browser-gateway', '/browser-gateway', 'NANOCLAW_HOST_BROWSER_GATEWAY_URL', 'NANOCLAW_BROWSER_GATEWAY_BEARER'],
        [
          'image-generation',
          '/image-generation',
          'NANOCLAW_HOST_IMAGE_GENERATION_URL',
          'NANOCLAW_IMAGE_GENERATION_BEARER',
        ],
      ]),
    );
  });

  it('owns per-feature container settings in the features, in extension order', () => {
    const configs = runtime.containerConfigs.map(({ extensionId, contribution }) => ({
      id: `${extensionId}/${contribution.name}`,
      hooks: (['prepare', 'mcpServers', 'mounts', 'env'] as const).filter((hook) => contribution[hook]),
      trusted: contribution.trustedTimeoutTools ?? [],
    }));
    expect(configs).toEqual(
      expect.arrayContaining([
        { id: 'qa-template/knowledge-base mounts', hooks: ['prepare'], trusted: [] },
        { id: 'nmem/memory server', hooks: ['mcpServers', 'env'], trusted: [] },
        { id: 'retrospective/review fork', hooks: [], trusted: ['review_fork'] },
      ]),
    );
    const ids = builtInHostExtensions.map((extension) => extension.id);
    const positions = runtime.containerConfigs.map((entry) => ids.indexOf(entry.extensionId));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });
});
