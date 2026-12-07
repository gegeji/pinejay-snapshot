import {
  HOST_CAPABILITY_NAMES,
  type HostCapabilityName,
  type HostExtension,
  type HostExtensionAPI,
  type HostExtensionEvent,
  type HostExtensionRegistrations,
} from '../../shared/contracts/host-extension.js';
import type { HostExtensionCapabilities } from '../../shared/contracts/host-capabilities.js';
import type { BoardWriteBackends } from '../../shared/contracts/host-service.js';
import { delegatedCapabilities } from './delegated-capabilities.js';
import { checkDisabledExtensions } from './disabled-extensions.js';
import { createExtensionScope, createRegistrationStore } from './extension-scope.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { approvalActionsApi } from './hooks/approval-actions.js';
import { boardApi, checkPanelContributions, panelApi } from './hooks/board.js';
import { channelsApi } from './hooks/channels.js';
import { cliApi } from './hooks/cli.js';
import { commandsApi } from './hooks/commands.js';
import { addDisabledExtensionsConfig, containerApi } from './hooks/container.js';
import { suggestedJobsApi } from './hooks/suggested-jobs.js';
import { deliveryActionsApi } from './hooks/delivery-actions.js';
import { deliveryPoliciesApi } from './hooks/delivery-policies.js';
import { eventsApi } from './hooks/events.js';
import { transcriptRecordAdaptersApi } from './hooks/transcript-records.js';
import { hostHooksApi } from './hooks/host-hooks.js';
import { outboundKindsApi } from './hooks/outbound-kinds.js';
import { responseHandlersApi } from './hooks/response-handlers.js';
import { routerApi } from './hooks/router.js';
import { checkServiceRequirements, servicesApi } from './hooks/services.js';
import { sweepJobsApi } from './hooks/sweep-jobs.js';
import { sweepApi } from './hooks/sweep.js';

export interface HostExtensionRuntime extends HostExtensionRegistrations {
  readonly extensions: readonly HostExtension[];
  readonly disabled: readonly string[];
}

export interface ComposeHostExtensionsOptions {
  settings?: HostExtensionAPI['settings'];
  install?: HostExtensionAPI['install'];
  recordEvent?: (event: HostExtensionEvent) => string;
  capabilities?: HostExtensionCapabilities;
  disabled?: readonly string[];
}

let runtimeEventSink: ((event: HostExtensionEvent) => string) | undefined;

export function installHostExtensionEventSink(sink: (event: HostExtensionEvent) => string): void {
  runtimeEventSink = sink;
}

export function composeHostExtensions(
  extensions: readonly HostExtension[],
  options: ComposeHostExtensionsOptions = {},
): HostExtensionRuntime {
  const known = new Set<string>();
  for (const [index, extension] of extensions.entries()) {
    if (!extension?.id || typeof extension.setup !== 'function') throw new Error(`Invalid Host extension at ${index}`);
    if (known.has(extension.id)) throw new Error(`Duplicate Host extension: ${extension.id}`);
    known.add(extension.id);
  }
  const disabled = checkDisabledExtensions(extensions, options.disabled ?? []);
  const enabled = extensions.filter((extension) => !disabled.includes(extension.id));
  const store = createRegistrationStore();
  const declaredCapabilities = new Map<string, readonly HostCapabilityName[]>();
  const capabilitySource = options.capabilities ?? delegatedCapabilities;
  const sink = () => options.recordEvent ?? runtimeEventSink;

  for (const extension of enabled) {
    const scope = createExtensionScope({ extension, store, known, disabled, sink });
    const declared = extension.capabilities ?? [];
    for (const name of declared) {
      if (!(HOST_CAPABILITY_NAMES as readonly string[]).includes(name)) {
        throw new Error(`Host extension ${extension.id} declares unknown capability ${String(name)}`);
      }
    }
    declaredCapabilities.set(extension.id, Object.freeze([...declared]));
    const granted = Object.fromEntries(declared.map((name) => [name, capabilitySource[name]]));
    const api = Object.freeze({
      ...(granted as unknown as Pick<HostExtensionAPI, HostCapabilityName>),
      settings: options.settings ?? hostExtensionSettings,
      install: options.install ?? hostInstall,
      ...(declared.includes('board') ? panelApi(scope) : {}),
      ...eventsApi(scope),
      ...transcriptRecordAdaptersApi(scope),
      ...approvalActionsApi(scope),
      ...deliveryActionsApi(scope),
      ...deliveryPoliciesApi(scope),
      ...responseHandlersApi(scope),
      ...routerApi(scope),
      ...sweepApi(scope),
      ...sweepJobsApi(scope),
      ...servicesApi(scope),
      ...outboundKindsApi(scope),
      ...boardApi(scope),
      ...suggestedJobsApi(scope),
      ...containerApi(scope),
      ...commandsApi(scope),
      ...cliApi(scope),
      ...channelsApi(scope),
      ...hostHooksApi(scope),
      isExtensionEnabled: (id: string) => {
        if (!known.has(id)) throw new Error(`Host extension ${extension.id} asked about unknown extension ${id}`);
        return !disabled.includes(id);
      },
    }) as HostExtensionAPI;
    extension.setup(api);
  }

  checkServiceRequirements(store.services, disabled);
  for (const extension of extensions) {
    if (!disabled.includes(extension.id) || !extension.whenDisabled) continue;
    const whenDisabled = extension.whenDisabled;
    store.services.push({
      extensionId: extension.id,
      service: { name: 'disabled state', phase: 'prepare', failure: 'degrade', start: () => whenDisabled() },
    });
  }
  addDisabledExtensionsConfig(store, disabled);
  checkPanelContributions(store);

  const { logicalChannelTemplates: _templates, suggestedJobStore, boardWriteBackends, ...lists } = store;
  const frozen = Object.fromEntries(
    Object.entries(lists).map(([key, value]) => [key, Object.freeze(value)]),
  ) as unknown as Omit<HostExtensionRegistrations, 'boardWriteBackends' | 'capabilities' | 'suggestedJobStore'>;
  return Object.freeze({
    ...frozen,
    extensions: Object.freeze([...enabled]),
    disabled,
    boardWriteBackends: Object.freeze({ ...boardWriteBackends }) as BoardWriteBackends,
    suggestedJobStore: suggestedJobStore?.store ?? null,
    capabilities: declaredCapabilities,
  });
}
