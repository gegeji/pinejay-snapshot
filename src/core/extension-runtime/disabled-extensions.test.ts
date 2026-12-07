import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { defineHostExtension, type HostExtension } from '../../shared/contracts/host-extension.js';
import { containerSkillOwner, mcpToolModuleOwner } from '../../shared/extension-host/feature-owners.js';
import {
  checkDisabledExtensions,
  componentExtensionId,
  disabledExtensionWarnings,
  disabledMonitoringExtensions,
  extensionsConfigPath,
  parseExtensionsConfig,
  readDisabledExtensions,
} from './disabled-extensions.js';
import { builtInHostExtensions } from '../../extensions/index.js';
import { composeHostExtensions } from './compose.js';
import { buildApprovalActionTables } from './hooks/approval-actions.js';
import { publishDeliveryActionContributions, _testOnly_resetDeliveryActionRegistry } from './hooks/delivery-actions.js';
import { composeResponseHandlerChain } from './hooks/response-handlers.js';
import { composeRouterExtensions, composeRouterPolicies } from './hooks/router.js';
import { composeSweepExtensions } from './hooks/sweep.js';

const compose = (disabled: readonly string[]) =>
  composeHostExtensions(builtInHostExtensions, {
    disabled,
    recordEvent: () => 'event',
  });

const inListOrder = (disabled: readonly string[]) =>
  builtInHostExtensions.map((extension) => extension.id).filter((id) => disabled.includes(id));

describe('extension settings file', () => {
  afterEach(() => fs.rmSync(extensionsConfigPath(), { force: true }));

  it('disables nothing when the file is absent', () => {
    expect(readDisabledExtensions()).toEqual([]);
  });

  it('reads the disabled list from the config root', () => {
    fs.mkdirSync(path.dirname(extensionsConfigPath()), { recursive: true });
    fs.writeFileSync(extensionsConfigPath(), JSON.stringify({ disabled: ['wiki', ' tts '] }));
    expect(readDisabledExtensions()).toEqual(['wiki', 'tts']);
  });

  it('accepts an empty object and an empty list', () => {
    expect(parseExtensionsConfig('{}', 'test')).toEqual([]);
    expect(parseExtensionsConfig('{"disabled": []}', 'test')).toEqual([]);
  });

  it('refuses a file that is not the expected shape, naming the file', () => {
    expect(() => parseExtensionsConfig('{disabled: [', '/cfg/extensions.json')).toThrow(
      /Invalid extension settings in \/cfg\/extensions.json: not JSON/,
    );
    expect(() => parseExtensionsConfig('["wiki"]', 'f')).toThrow(/expected an object/);
    expect(() => parseExtensionsConfig('{"disable": ["wiki"]}', 'f')).toThrow(/unknown key disable/);
    expect(() => parseExtensionsConfig('{"disabled": "wiki"}', 'f')).toThrow(/must be a list/);
    expect(() => parseExtensionsConfig('{"disabled": ["wiki", ""]}', 'f')).toThrow(/must be a list/);
    expect(() => parseExtensionsConfig('{"disabled": [1]}', 'f')).toThrow(/must be a list/);
    expect(() => parseExtensionsConfig('{"disabled": null}', 'f')).toThrow(/must be a list/);
    expect(() => parseExtensionsConfig('', 'f')).toThrow(/not JSON/);
    expect(() => parseExtensionsConfig('\uFEFF{"disabled": []}', 'f')).toThrow(/not JSON/);
  });
});

describe('disabling a Host extension', () => {
  it('lets scheduling be disabled: only the agent-facing task actions go away', () => {
    const full = compose([]);
    const runtime = compose(['scheduling']);
    const actionsOf = (entries: typeof full.deliveryActions) =>
      entries.filter((entry) => entry.componentId === 'module:scheduling').flatMap((entry) => entry.actions);

    expect(actionsOf(full.deliveryActions).map((entry) => entry.action)).toContain('schedule_task');
    expect(runtime.disabled).toEqual(['scheduling']);
    expect(actionsOf(runtime.deliveryActions)).toEqual([]);
    expect(composeSweepExtensions(runtime.sweepPhases).afterWake.map((phase) => phase.id)).toEqual(
      composeSweepExtensions(full.sweepPhases).afterWake.map((phase) => phase.id),
    );
  });

  it('lets agent-to-agent be disabled: no create_agent, no agent routing, nothing registered for destinations', () => {
    const full = compose([]);
    const runtime = compose(['agent-to-agent']);

    expect(full.deliveryActions.some((entry) => entry.componentId === 'module:agent-to-agent')).toBe(true);
    expect(full.deliveryPolicyEntries.some((entry) => entry.extensionId === 'agent-to-agent')).toBe(true);
    expect(runtime.disabled).toEqual(['agent-to-agent']);
    expect(runtime.deliveryActions.some((entry) => entry.componentId === 'module:agent-to-agent')).toBe(false);
    expect(runtime.deliveryPolicyEntries.some((entry) => entry.extensionId === 'agent-to-agent')).toBe(false);
    expect(full.containerConfigs.map((entry) => entry.contribution.name)).not.toContain('destinations');
  });

  const commandsOf = (runtime: ReturnType<typeof compose>) =>
    runtime.cliCommands.map((entry) => [entry.extensionId, entry.command.name]);

  it('lets cli be disabled: its resources, approval action and delivery action go, other extensions keep their commands', () => {
    const full = compose([]);
    const runtime = compose(['cli']);

    expect(full.cliResources.some((entry) => entry.extensionId === 'cli')).toBe(true);
    expect(runtime.disabled).toEqual(['cli']);
    expect(runtime.cliResources.some((entry) => entry.extensionId === 'cli')).toBe(false);
    expect(runtime.cliResources.map((entry) => entry.resource.plural)).toEqual(
      full.cliResources.filter((entry) => entry.extensionId !== 'cli').map((entry) => entry.resource.plural),
    );
    expect(runtime.approvalActions.some((entry) => entry.componentId === 'cli')).toBe(false);
    expect(runtime.deliveryActions.some((entry) => entry.componentId === 'cli')).toBe(false);
    expect(runtime.cliCommands.some((entry) => entry.extensionId === 'cli')).toBe(false);
    expect(commandsOf(runtime)).toEqual(commandsOf(full).filter(([id]) => id !== 'cli'));
    expect(commandsOf(runtime)).toContainEqual(['nmem', 'nmem-settings-list']);
    expect(commandsOf(runtime)).toContainEqual(['wiki', 'wiki-backfill-run']);
  });

  it.each([
    { id: 'nmem', disabled: ['nmem', 'hermes'], kept: 'wiki' },
    { id: 'wiki', disabled: ['wiki'], kept: 'nmem' },
  ])('removes the commands $id registers when $id is disabled, and keeps the others', ({ id, disabled, kept }) => {
    const full = compose([]);
    const runtime = compose(disabled);

    expect(commandsOf(full).filter(([owner]) => owner === id).length).toBeGreaterThan(0);
    expect(runtime.cliCommands.some((entry) => entry.extensionId === id)).toBe(false);
    expect(commandsOf(runtime)).toEqual(commandsOf(full).filter(([owner]) => !disabled.includes(owner as string)));
    expect(commandsOf(runtime).some(([owner]) => owner === kept)).toBe(true);
  });

  it('has no required extensions: every extension can be disabled', () => {
    expect(builtInHostExtensions.some((extension) => 'required' in extension)).toBe(false);
    for (const extension of builtInHostExtensions) {
      const listed = new Set([extension.id]);
      for (let grew = true; grew;) {
        grew = false;
        for (const other of builtInHostExtensions) {
          if (!listed.has(other.id) && other.dependsOn?.some((id) => listed.has(id))) grew = !!listed.add(other.id);
        }
      }
      expect(() => compose([...listed]), extension.id).not.toThrow();
    }
  });

  it('lets server-login be disabled: no login routes and no login service', () => {
    const full = compose([]);
    const runtime = compose(['server-login']);
    const fromLogin = <T extends { extensionId: string }>(entries: readonly T[]) =>
      entries.filter((entry) => entry.extensionId === 'server-login');
    expect(fromLogin(full.boardRoutes).length).toBeGreaterThan(0);
    expect(fromLogin(full.services).length).toBeGreaterThan(0);
    expect(runtime.disabled).toEqual(['server-login']);
    expect(fromLogin(runtime.boardRoutes)).toEqual([]);
    expect(fromLogin(runtime.services)).toEqual([]);
  });

  it('lets chronicle be disabled: no web adapter, no Chronicle services, routes, kinds or sweep phases', () => {
    const full = compose([]);
    const runtime = compose(['chronicle']);
    const fromChronicle = <T extends { extensionId: string }>(entries: readonly T[]) =>
      entries.filter((entry) => entry.extensionId === 'chronicle');
    expect(fromChronicle(full.services).length).toBeGreaterThan(0);
    expect(fromChronicle(full.boardRoutes).length).toBeGreaterThan(0);
    expect(full.channelAdapters.map((entry) => entry.name)).toContain('web');
    expect(runtime.disabled).toEqual(['chronicle']);
    expect(fromChronicle(runtime.services).map((entry) => entry.service.name)).toEqual(['disabled state']);
    expect(fromChronicle(runtime.boardRoutes)).toEqual([]);
    expect(runtime.channelAdapters.map((entry) => entry.name)).not.toContain('web');
    expect(fromChronicle(runtime.containerServices)).toEqual([]);
    expect(fromChronicle(runtime.outboundKinds)).toEqual([]);
    expect(composeSweepExtensions(runtime.sweepPhases).afterWake.map((phase) => phase.id)).not.toContain(
      'chronicle-panel-checks',
    );
    expect(builtInHostExtensions.every((extension) => !extension.dependsOn?.includes('chronicle'))).toBe(true);
  });

  it('names the disabled extensions that declare a startup warning, in extension order', () => {
    expect(disabledExtensionWarnings(builtInHostExtensions, ['wiki'])).toEqual([]);
    expect(disabledExtensionWarnings(builtInHostExtensions, ['server-login', 'wiki']).map((e) => e.id)).toEqual([
      'server-login',
    ]);
  });

  it('fails startup on an unknown id instead of ignoring it', () => {
    expect(() => compose(['missing-module'])).toThrow(/Cannot disable Host extensions: unknown extension missing-module/);
    expect(() => compose(['wiki', 'wiki'])).toThrow(/wiki is listed twice/);
  });

  it('ignores the id of a removed extension that an installation still lists', () => {
    const runtime = compose(['retrospective', 'skill-curator']);
    expect(runtime.disabled).toEqual(['retrospective']);
    expect(runtime.extensions.map((extension) => extension.id)).not.toContain('skill-curator');
  });

  it('fails startup when an enabled extension depends on a disabled one, naming the dependent', () => {
    expect(() => compose(['feeds'])).toThrow(
      /email depends on feeds; disable email as well or keep feeds enabled.*hermes depends on feeds.*feedback depends on feeds/,
    );
    expect(() => compose(['learning'])).toThrow(/qa-template depends on learning/);
  });

  it('lets logical-channel-switch run without the topic templates when qa-template and learning are disabled', () => {
    const full = compose([]);
    expect(full.disabled).toEqual([]);
    const runtime = compose(['qa-template', 'learning']);
    expect(runtime.disabled).toEqual(['qa-template', 'learning']);
    expect(runtime.extensions.map((extension) => extension.id)).toContain('logical-channel-switch');
  });

  it('has no extension called permissions or approvals: both belong to the core', () => {
    const ids = builtInHostExtensions.map((extension) => extension.id);
    expect(ids).not.toContain('permissions');
    expect(ids).not.toContain('approvals');
    expect(() => compose(['permissions'])).toThrow(/unknown extension permissions/);
  });

  it('leaves no request gate and no extension answer when logical-channel-switch is disabled', () => {
    const runtime = compose(['logical-channel-switch']);
    expect(composeRouterPolicies(runtime.routerPolicies)).toEqual({});
    expect(composeResponseHandlerChain(runtime.responseHandlers)).toEqual([]);
  });

  it('composes when the dependents are listed as well, and every hook composes what is left', () => {
    const disabled = ['feeds', 'email', 'feedback', 'hermes', 'x-browser', 'retrospective', 'wiki', 'tts'];
    const runtime = compose(disabled);
    expect(runtime.disabled).toEqual(inListOrder(disabled));

    const approvals = buildApprovalActionTables(runtime.approvalActions);
    expect(approvals.catalog.components.map((entry) => entry.componentId)).not.toContain('retrospective');

    expect(runtime.deliveryActions.map((entry) => entry.componentId)).not.toContain('module:hermes');
    _testOnly_resetDeliveryActionRegistry();
    try {
      expect(() => publishDeliveryActionContributions(runtime.deliveryActions, runtime.disabled)).not.toThrow();
    } finally {
      _testOnly_resetDeliveryActionRegistry();
    }

    const sweep = composeSweepExtensions(runtime.sweepPhases);
    expect(sweep.beforeWake.map((phase) => phase.id)).not.toContain('hermes-prewake');

    const router = composeRouterExtensions(runtime.routerExtensions);
    expect(router.interceptors.filter((entry) => entry.componentId === 'feeds')).toEqual([]);
    expect(() => composeRouterPolicies(runtime.routerPolicies)).not.toThrow();

    const chain = composeResponseHandlerChain(runtime.responseHandlers);
    expect(chain.some((entry) => entry.componentId === 'module:logical-channel-switch')).toBe(true);
  });

  it('fails startup when a service requires a service of a disabled extension', () => {
    const extensions: HostExtension[] = [
      defineHostExtension({
        id: 'base',
        setup(api) {
          api.registerService({ name: 'store', phase: 'prepare', failure: 'fail-start', start: async () => null });
        },
      }),
      defineHostExtension({
        id: 'reader',
        setup(api) {
          api.registerService({
            name: 'worker',
            phase: 'background',
            failure: 'degrade',
            requires: ['base/store'],
            start: async () => null,
          });
        },
      }),
    ];
    const run = (disabled: string[]) => composeHostExtensions(extensions, { disabled, recordEvent: () => 'event' });
    expect(() => run(['base'])).toThrow(
      /service reader\/worker requires base\/store; disable reader as well or keep base enabled/,
    );
    expect(run(['base', 'reader']).services).toEqual([]);
    expect(run([]).services).toHaveLength(2);
  });

  it('refuses a contribution whose component belongs to another extension', () => {
    const extension = defineHostExtension({
      id: 'owner',
      setup(api) {
        api.addDeliveryActions({ componentId: 'module:someone-else', actions: [] });
      },
    });
    expect(() => composeHostExtensions([extension], { recordEvent: () => 'event' })).toThrow(
      /owner registers component module:someone-else, which it does not own/,
    );
  });

  it('allows at most one provider of topic templates', () => {
    const provider = (id: string) =>
      defineHostExtension({
        id,
        setup(api) {
          api.provideLogicalChannelTemplates({ create: () => ({ logicalChannelId: id }) });
        },
      });
    expect(() => composeHostExtensions([provider('a'), provider('b')], { recordEvent: () => 'event' })).toThrow(
      /Logical-channel templates are provided by both a and b/,
    );
  });

  it('tells an extension whether another one is enabled, and refuses unknown ids', () => {
    const answers: boolean[] = [];
    const asker = defineHostExtension({
      id: 'asker',
      setup(api) {
        answers.push(api.isExtensionEnabled('other'));
        api.registerService({
          name: 'probe',
          phase: 'prepare',
          failure: 'degrade',
          start: async () => api.isExtensionEnabled('typo'),
        });
      },
    });
    const other = defineHostExtension({ id: 'other', setup() {} });
    composeHostExtensions([asker, other], { recordEvent: () => 'event' });
    composeHostExtensions([asker, other], { recordEvent: () => 'event', disabled: ['other'] });
    expect(answers).toEqual([true, false]);
    const unknown = defineHostExtension({
      id: 'unknown',
      setup(api) {
        api.isExtensionEnabled('typo');
      },
    });
    expect(() => composeHostExtensions([unknown], { recordEvent: () => 'event' })).toThrow(
      /unknown asked about unknown extension typo/,
    );
  });

  it('turns the nmem update notifier off when ops-alerts, which would deliver it, is disabled', () => {
    const notifier = (disabled: string[]) =>
      compose(disabled).services.find(
        (entry) => entry.extensionId === 'nmem' && entry.service.name === 'update notifier',
      )!.service;
    expect(notifier([]).enabled?.({ rehearsal: false })).toBe(true);
    expect(notifier(['ops-alerts']).enabled?.({ rehearsal: false })).toBe(false);
  });

  it('marks ops-alerts, backup-freshness and host-self-probe as monitoring extensions', () => {
    const monitoring = (id: string) => builtInHostExtensions.find((extension) => extension.id === id)?.monitoring;
    for (const id of ['ops-alerts', 'backup-freshness', 'host-self-probe']) expect(monitoring(id), id).toBe(true);
    expect(monitoring('wiki')).toBeFalsy();
  });

  it('names the monitoring extensions that are disabled, in extension order', () => {
    expect(disabledMonitoringExtensions(builtInHostExtensions, ['wiki'])).toEqual([]);
    expect(disabledMonitoringExtensions(builtInHostExtensions, ['host-self-probe', 'wiki', 'ops-alerts'])).toEqual(
      inListOrder(['host-self-probe', 'ops-alerts']),
    );
  });

  it('warns when an action arrives that no enabled extension handles', async () => {
    vi.resetModules();
    const { log } = await import('../../shared/log.js');
    const registry = await import('./hooks/delivery-actions.js');
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    try {
      registry.publishDeliveryActionContributions(
        [{ componentId: 'feeds', actions: [{ action: 'write', handler: async () => undefined }] }],
        ['x'],
      );
      expect(registry.resolveDeliveryAction('unknown')).toBeUndefined();
      expect(warn).toHaveBeenCalledWith('System action dropped: no enabled extension handles it', {
        action: 'unknown',
        disabledExtensions: ['x'],
      });
      warn.mockClear();
      expect(registry.resolveDeliveryAction('write')).toBeTypeOf('function');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      registry._testOnly_resetDeliveryActionRegistry();
    }
  });

  it('rejects declared dependencies on unknown or own ids', () => {
    const lonely = defineHostExtension({ id: 'lonely', dependsOn: ['missing'], setup() {} });
    expect(() => checkDisabledExtensions([lonely], [])).toThrow(/lonely depends on unknown extension missing/);
    expect(() => defineHostExtension({ id: 'self', dependsOn: ['self'], setup() {} })).toThrow(/invalid dependency/);
  });

  it('maps every built-in component to the extension that registered it', () => {
    const runtime = compose([]);
    const ids = new Set(builtInHostExtensions.map((extension) => extension.id));
    const components = [
      ...runtime.approvalActions,
      ...runtime.deliveryActions,
      ...runtime.responseHandlers,
      ...runtime.sweepPhases,
      ...runtime.routerExtensions,
      ...runtime.routerPolicies,
    ].map((entry) => entry.componentId);
    expect(components.length).toBeGreaterThan(0);
    expect(components.filter((id) => !ids.has(componentExtensionId(id)))).toEqual([]);
  });
});

describe('the Host composition at module load', () => {
  afterEach(() => {
    fs.rmSync(extensionsConfigPath(), { force: true });
    vi.resetModules();
  });

  it('reads the settings file and leaves the disabled pieces out of every hook', async () => {
    const disabled = ['wiki', 'retrospective', 'feeds', 'email', 'feedback', 'hermes'];
    fs.mkdirSync(path.dirname(extensionsConfigPath()), { recursive: true });
    fs.writeFileSync(extensionsConfigPath(), JSON.stringify({ disabled }));
    vi.resetModules();
    const { builtInHostRegistrations: registrations } = await import('./built-in-registrations.js');
    expect(registrations.disabled).toEqual(inListOrder(disabled));
    expect(
      buildApprovalActionTables(registrations.approvalActions).catalog.components.map((entry) => entry.componentId),
    ).not.toContain('retrospective');
    expect(registrations.deliveryActions.map((entry) => entry.componentId)).not.toContain('feeds');
    expect(composeSweepExtensions(registrations.sweepPhases).beforeWake.map((phase) => phase.id)).not.toContain(
      'hermes-prewake',
    );
    expect(
      composeRouterExtensions(registrations.routerExtensions).interceptors.filter(
        (entry) => entry.componentId === 'feeds',
      ),
    ).toEqual([]);
  });

  it('warns at startup when server-login is disabled, and stays quiet when it is enabled', async () => {
    vi.resetModules();
    const { log } = await import('../../shared/log.js');
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    try {
      await import('./built-in-registrations.js');
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('server-login'), expect.anything());

      fs.mkdirSync(path.dirname(extensionsConfigPath()), { recursive: true });
      fs.writeFileSync(extensionsConfigPath(), JSON.stringify({ disabled: ['server-login'] }));
      vi.resetModules();
      const { log: freshLog } = await import('../../shared/log.js');
      const freshWarn = vi.spyOn(freshLog, 'warn').mockImplementation(() => undefined);
      await import('./built-in-registrations.js');
      expect(freshWarn).toHaveBeenCalledWith(expect.stringMatching(/server-login is disabled.*cannot be renewed/), {
        extension: 'server-login',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('loads with chronicle disabled', async () => {
    fs.mkdirSync(path.dirname(extensionsConfigPath()), { recursive: true });
    fs.writeFileSync(extensionsConfigPath(), JSON.stringify({ disabled: ['chronicle'] }));
    vi.resetModules();
    const { builtInHostRegistrations: registrations } = await import('./built-in-registrations.js');
    expect(registrations.disabled).toEqual(['chronicle']);
  });
});

describe('container features of disabled extensions', () => {
  it('tells every container which Host extensions are disabled, and nothing when none are', () => {
    const passed = (disabled: string[]) =>
      compose(disabled)
        .containerConfigs.filter((entry) => entry.contribution.name === 'disabled-extensions')
        .flatMap((entry) =>
          entry.contribution.env!({
            agentGroupId: 'g',
            config: {} as never,
            sharedDataAllowed: false,
            hostAddress: 'h',
          }),
        );
    expect(passed([])).toEqual([]);
    expect(passed(['tts', 'wiki'])).toEqual([
      { name: 'NANOCLAW_DISABLED_EXTENSIONS', value: 'wiki,tts', forward: true },
    ]);
  });

  it('declares a Host extension or the container as the owner of every MCP tool module and container skill', () => {
    const ids = new Set(builtInHostExtensions.map((extension) => extension.id));
    const toolsDir = path.join('container', 'agent-runner', 'src', 'shared', 'mcp-tools');
    const files = fs.readdirSync(toolsDir);
    const modules = files
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && file !== 'server.ts')
      .filter((file) => /^\s*registerModuleTools\(/m.test(fs.readFileSync(path.join(toolsDir, file), 'utf8')))
      .map((file) => file.slice(0, -'.ts'.length));
    const instructionModules = files
      .filter((file) => file.endsWith('.instructions.md'))
      .map((file) => file.slice(0, -'.instructions.md'.length));
    expect(instructionModules.filter((name) => !modules.includes(name))).toEqual([]);

    const owners = [
      ...modules.map((name) => mcpToolModuleOwner(name)),
      ...fs.readdirSync(path.join('container', 'skills')).map((skill) => containerSkillOwner(skill)),
    ];
    expect(owners.filter((owner) => owner !== null && !ids.has(owner))).toEqual([]);
    expect(containerSkillOwner('voice-reply')).toBe('tts');
  });
});

describe('rows a disabled extension leaves behind', () => {
  const extension = (id: string, whenDisabled?: () => void) =>
    defineHostExtension({ id, whenDisabled, setup: () => undefined });
  const composed = (extensions: HostExtension[], disabled: string[]) =>
    composeHostExtensions(extensions, { disabled, recordEvent: () => 'event' });

  it('plans a prepare step for a disabled extension that declares whenDisabled, and runs it', () => {
    const off = vi.fn();
    const runtime = composed([extension('off', off), extension('on', vi.fn())], ['off']);
    const steps = runtime.services.filter((entry) => entry.service.name === 'disabled state');
    expect(steps.map((entry) => [entry.extensionId, entry.service.phase, entry.service.failure])).toEqual([
      ['off', 'prepare', 'degrade'],
    ]);
    expect(off).not.toHaveBeenCalled();
    steps[0].service.start({} as never);
    expect(off).toHaveBeenCalledTimes(1);
  });

  it('plans nothing for an enabled extension, or one that declares no step', () => {
    const marked = vi.fn();
    const runtime = composed([extension('plain'), extension('marks', marked)], ['plain']);
    expect(runtime.services.filter((entry) => entry.service.name === 'disabled state')).toEqual([]);
    expect(marked).not.toHaveBeenCalled();
  });

  it('is declared by chronicle and by no other built-in extension', () => {
    expect(builtInHostExtensions.filter((entry) => entry.whenDisabled).map((entry) => entry.id)).toEqual(['chronicle']);
    const runtime = compose(['chronicle']);
    expect(
      runtime.services.filter((entry) => entry.service.name === 'disabled state').map((e) => e.extensionId),
    ).toEqual(['chronicle']);
    expect(compose([]).services.some((entry) => entry.service.name === 'disabled state')).toBe(false);
  });
});
