import type { ExtensionContext } from '../../shared/contracts/extension-context.js';
import type {
  HostExtension,
  HostExtensionAPI,
  HostExtensionEvent,
  HostExtensionRegistrations,
} from '../../shared/contracts/host-extension.js';
import type { SuggestedJobStore } from '../../shared/contracts/host-capabilities.js';
import type { LogicalChannelTemplates } from '../../shared/contracts/shared/logical-channel-binding-card.js';
import type { PanelContribution } from '../../shared/contracts/shared/panel.js';
import { componentExtensionId } from './disabled-extensions.js';
import { invokeExtensionHandlerAsync, invokeExtensionHandlerSync } from './handler-boundary.js';

type Writable<T> = { -readonly [K in keyof T]: T[K] extends readonly (infer U)[] ? U[] : T[K] };

export type RegistrationStore = Writable<
  Omit<HostExtensionRegistrations, 'boardWriteBackends' | 'panelContributions' | 'capabilities' | 'suggestedJobStore'>
> & {
  boardWriteBackends: Record<string, unknown>;
  panelContributions: PanelContribution[];
  logicalChannelTemplates: { extensionId: string; templates: LogicalChannelTemplates } | null;
  suggestedJobStore: { extensionId: string; store: SuggestedJobStore } | null;
};

export function createRegistrationStore(): RegistrationStore {
  return {
    approvalActions: [],
    deliveryActions: [],
    deliveryPolicies: [],
    deliveryPolicyFactories: [],
    deliveryPolicyEntries: [],
    responseHandlers: [],
    routerExtensions: [],
    routerPolicies: [],
    sweepPhases: [],
    services: [],
    containerServices: [],
    outboundKinds: [],
    sweepJobs: [],
    boardRoutes: [],
    boardWriteBackends: {},
    sessionEvidenceReaders: [],
    channelOutboundKinds: [],
    containerConfigs: [],
    commands: [],
    fixedRuntimeGroupIds: [],
    cliResources: [],
    cliCommands: [],
    instructionFragments: [],
    channelCallbacks: [],
    inboundHooks: [],
    beforeWakeHooks: [],
    wakeObservers: [],
    channelInboundPolicies: [],
    channelSendMethods: [],
    channelAdapters: [],
    eventKinds: [],
    transcriptRecordAdapters: [],
    panelContributions: [],
    logicalChannelTemplates: null,
    suggestedJobStore: null,
  };
}

export interface ExtensionScope {
  readonly extension: HostExtension;
  readonly id: string;
  readonly store: RegistrationStore;
  readonly known: ReadonlySet<string>;
  readonly disabled: readonly string[];
  sink(): ((event: HostExtensionEvent) => string) | undefined;
  record(event: HostExtensionEvent): string;
  ownComponent(componentId: string): void;
  sync<T>(hook: string, context: ExtensionContext, gate: boolean, handle: () => T, failed: (error: unknown) => T): T;
  call<T>(
    hook: string,
    context: ExtensionContext,
    gate: boolean,
    handle: () => T | Promise<T>,
    failed: (error: unknown) => T,
  ): Promise<T>;
}

export function createExtensionScope(args: {
  extension: HostExtension;
  store: RegistrationStore;
  known: ReadonlySet<string>;
  disabled: readonly string[];
  sink: () => ((event: HostExtensionEvent) => string) | undefined;
}): ExtensionScope {
  const { extension } = args;
  const record = (event: HostExtensionEvent): string => {
    const sink = args.sink();
    if (!sink) throw new Error('Host runtime event sink unavailable');
    return sink(event);
  };
  return Object.freeze({
    extension,
    id: extension.id,
    store: args.store,
    known: args.known,
    disabled: args.disabled,
    sink: args.sink,
    record,
    ownComponent(componentId: string) {
      if (componentExtensionId(componentId) !== extension.id) {
        throw new Error(`Host extension ${extension.id} registers component ${componentId}, which it does not own`);
      }
    },
    sync: <T>(
      hook: string,
      context: ExtensionContext,
      gate: boolean,
      handle: () => T,
      failed: (error: unknown) => T,
    ): T => invokeExtensionHandlerSync({ extensionId: extension.id, hook, handle }, context, gate, record, failed),
    call: <T>(
      hook: string,
      context: ExtensionContext,
      gate: boolean,
      handle: () => T | Promise<T>,
      failed: (error: unknown) => T,
    ): Promise<T> =>
      invokeExtensionHandlerAsync({ extensionId: extension.id, hook, handle }, context, gate, record, failed),
  });
}

export type ApiPart<K extends keyof HostExtensionAPI> = Pick<HostExtensionAPI, K>;

export function unique(label: string, values: readonly string[], value: string): void {
  if (!value) throw new Error(`Invalid ${label}: empty`);
  if (values.includes(value)) throw new Error(`Duplicate ${label}: ${value}`);
}

export function requireNamedHandler(
  scope: ExtensionScope,
  label: string,
  value: { readonly name?: string; readonly handle?: unknown } | undefined,
): void {
  if (!value?.name || typeof value.handle !== 'function') throw new Error(`Invalid ${label} in ${scope.id}`);
}

export const rethrow = (error: unknown): never => {
  throw error;
};

export function deliveryContext(messageId: string, sessionId: string, agentGroupId: string): ExtensionContext {
  return { deliveryId: messageId, sessionId, agentGroupId };
}
