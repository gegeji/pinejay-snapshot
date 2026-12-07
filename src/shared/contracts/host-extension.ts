import type { ChannelRegistration } from '../channels/adapter.js';
import type { CliCommand, CliResource } from './cli-resource.js';
import type { ApprovalActionContribution } from './approval-handler.js';
import type { ChannelCallback } from './channel-callback.js';
import type { DeliveryActionContribution } from './delivery-action.js';
import type { DeliveryPolicy, DeliveryPolicyDependencies } from './delivery-policy.js';
import type { ResponseHandlerContribution } from './response-handler.js';
import type { RouterExtensionContribution } from './router-extension.js';
import type { RouterPolicyContribution } from './router-policy.js';
import type { SweepPhaseContribution } from './sweep-extension.js';
import type { ExtensionContext } from './extension-context.js';
import type { HostExtensionCapabilities, SuggestedJobStore } from './host-capabilities.js';
import type { HostInstall } from './host-install.js';
import type {
  BeforeWakeHook,
  WakeObserverHook,
  ChannelInboundPolicy,
  ChannelSendMethod,
  ExtensionEventKind,
  InboundHook,
} from './host-hooks.js';
import type { HostCommand } from './host-command.js';
import type { PanelContribution, PanelContributionInput } from './shared/panel.js';
import type { LogicalChannelTemplates } from './shared/logical-channel-binding-card.js';
import type { InstructionFragmentContribution } from './instruction-fragment.js';
import type { TranscriptRecordAdapter } from './transcript-record-adapter.js';
import type {
  BoardRoute,
  BoardWriteBackends,
  ChannelOutboundKind,
  ContainerConfigContribution,
  ContainerService,
  HostService,
  SessionEvidenceReader,
  OutboundKindHandler,
  SweepJob,
} from './host-service.js';

export interface HostExtensionEvent {
  severity: 'info' | 'warn' | 'error' | 'critical';
  summary: string;
  agentGroupId?: string | null;
  sessionId?: string | null;
  taskId?: string | null;
  causationId?: string | null;
  occurredAt?: string;
  detail: { kind: string; componentId?: string; [key: string]: unknown };
}

export interface HostExtensionRegistrations {
  readonly approvalActions: readonly ApprovalActionContribution[];
  readonly deliveryActions: readonly DeliveryActionContribution[];
  readonly deliveryPolicies: readonly DeliveryPolicy[];
  readonly deliveryPolicyFactories: readonly ((dependencies: DeliveryPolicyDependencies) => DeliveryPolicy)[];
  /** Policies and factories in extension order, for the delivery policy chain. */
  readonly deliveryPolicyEntries: readonly (
    | { readonly extensionId: string; readonly policy: DeliveryPolicy }
    | { readonly extensionId: string; readonly factory: (dependencies: DeliveryPolicyDependencies) => DeliveryPolicy }
  )[];
  readonly responseHandlers: readonly ResponseHandlerContribution[];
  readonly routerExtensions: readonly RouterExtensionContribution[];
  readonly routerPolicies: readonly RouterPolicyContribution[];
  readonly sweepPhases: readonly SweepPhaseContribution[];
  readonly services: readonly { readonly extensionId: string; readonly service: HostService<unknown> }[];
  readonly containerServices: readonly { readonly extensionId: string; readonly service: ContainerService }[];
  readonly outboundKinds: readonly { readonly extensionId: string; readonly handler: OutboundKindHandler }[];
  readonly sweepJobs: readonly { readonly extensionId: string; readonly job: SweepJob }[];
  readonly boardRoutes: readonly { readonly extensionId: string; readonly route: BoardRoute }[];
  /** Write-plane operations, each from at most one extension. */
  readonly boardWriteBackends: BoardWriteBackends;
  readonly sessionEvidenceReaders: readonly SessionEvidenceReader[];
  readonly channelOutboundKinds: readonly { readonly extensionId: string; readonly kind: ChannelOutboundKind }[];
  readonly containerConfigs: readonly {
    readonly extensionId: string;
    readonly contribution: ContainerConfigContribution;
  }[];
  readonly commands: readonly { readonly extensionId: string; readonly command: HostCommand }[];
  readonly fixedRuntimeGroupIds: readonly string[];
  readonly cliResources: readonly { readonly extensionId: string; readonly resource: CliResource }[];
  readonly cliCommands: readonly { readonly extensionId: string; readonly command: CliCommand }[];
  readonly instructionFragments: readonly {
    readonly extensionId: string;
    readonly contribution: InstructionFragmentContribution;
  }[];
  readonly channelCallbacks: readonly { readonly extensionId: string; readonly callback: ChannelCallback }[];
  readonly inboundHooks: readonly { readonly extensionId: string; readonly hook: InboundHook }[];
  readonly beforeWakeHooks: readonly { readonly extensionId: string; readonly hook: BeforeWakeHook }[];
  readonly wakeObservers: readonly { readonly extensionId: string; readonly hook: WakeObserverHook }[];
  readonly channelInboundPolicies: readonly { readonly extensionId: string; readonly policy: ChannelInboundPolicy }[];
  readonly channelSendMethods: readonly { readonly extensionId: string; readonly method: ChannelSendMethod }[];
  readonly channelAdapters: readonly {
    readonly extensionId: string;
    readonly name: string;
    readonly registration: ChannelRegistration;
  }[];
  readonly eventKinds: readonly { readonly extensionId: string; readonly kind: ExtensionEventKind }[];
  readonly transcriptRecordAdapters: readonly {
    readonly extensionId: string;
    readonly adapter: TranscriptRecordAdapter;
  }[];
  readonly panelContributions: readonly PanelContribution[];
  readonly suggestedJobStore: SuggestedJobStore | null;
  readonly capabilities: ReadonlyMap<string, readonly HostCapabilityName[]>;
}

export const HOST_CAPABILITY_NAMES = [
  'agent',
  'messages',
  'sessions',
  'state',
  'board',
  'render',
  'containers',
  'models',
  'logicalChannels',
] as const;
export type HostCapabilityName = (typeof HOST_CAPABILITY_NAMES)[number] & keyof HostExtensionCapabilities;

export interface HostSettingReadOptions {
  readonly source?: 'process';
}

export interface HostExtensionSettings {
  get(key: string, options?: HostSettingReadOptions): string | undefined;
  processEnv(): NodeJS.ProcessEnv;
}

export type HostExtensionAPI<C extends HostCapabilityName = HostCapabilityName> = HostExtensionBaseAPI &
  Pick<HostExtensionCapabilities, C> &
  ('board' extends C ? HostExtensionPanelAPI : unknown);

export interface HostExtensionPanelAPI {
  /**
   * Declares, as data, what the extension puts on the Web panel. Composition
   * checks every contribution against its slot's spec in
   * `contracts/shared/panel.ts` and fails startup on any problem.
   */
  contributePanel(contribution: PanelContributionInput): void;
}

export interface HostExtensionBaseAPI {
  readonly settings: HostExtensionSettings;
  readonly install: HostInstall;
  readonly events: {
    record(context: ExtensionContext, event: Omit<HostExtensionEvent, 'causationId' | 'taskId'>): string;
  };
  addApprovalActions(value: ApprovalActionContribution): void;
  addDeliveryActions(value: DeliveryActionContribution): void;
  addDeliveryPolicy(value: DeliveryPolicy): void;
  addDeliveryPolicyFactory(factory: (dependencies: DeliveryPolicyDependencies) => DeliveryPolicy): void;
  addResponseHandlers(value: ResponseHandlerContribution): void;
  addRouterExtensions(value: RouterExtensionContribution): void;
  addRouterPolicies(value: RouterPolicyContribution): void;
  addSweepPhases(value: SweepPhaseContribution): void;
  registerService<T>(service: HostService<T>): void;
  registerContainerService(service: ContainerService): void;
  registerOutboundKind(handler: OutboundKindHandler): void;
  registerSweepJob(job: SweepJob): void;
  registerBoardRoute(route: BoardRoute): void;
  registerBoardWriteBackends(backends: BoardWriteBackends): void;
  registerSessionEvidenceReader(reader: SessionEvidenceReader): void;
  registerChannelOutboundKind(kind: ChannelOutboundKind): void;
  contributeContainerConfig(contribution: ContainerConfigContribution): void;
  registerCommand(command: HostCommand): void;
  declareFixedRuntimeGroups(agentGroupIds: readonly string[]): void;
  registerCliResource(resource: CliResource): void;
  registerCliCommand(command: CliCommand): void;
  contributeInstructionFragment(contribution: InstructionFragmentContribution): void;
  registerChannelCallback(callback: ChannelCallback): void;
  on(event: 'inbound', hook: InboundHook): void;
  on(event: 'before_wake', hook: BeforeWakeHook): void;
  on(event: 'wake', hook: WakeObserverHook): void;
  registerChannelInboundPolicy(policy: ChannelInboundPolicy): void;
  registerChannelSendMethod(method: ChannelSendMethod): void;
  /**
   * A whole channel adapter this feature owns. The core starts it with the
   * other channels and drains, retries and receipts its outbound rows as for
   * any channel. The name must not be taken by a core channel.
   */
  registerChannelAdapter(name: string, registration: ChannelRegistration): void;
  registerEventKinds(kinds: readonly ExtensionEventKind[]): void;
  /**
   * Reads a provider's session record type the core parser does not know into
   * a typed transcript item. Each `(provider, recordType)` pair belongs to one
   * extension; an adapter that throws leaves the record in its generic display.
   */
  registerTranscriptRecordAdapter(adapter: TranscriptRecordAdapter): void;
  /**
   * Offer the topic templates (book, general QA, course) the logical-channel
   * binding card can create. At most one extension provides them.
   */
  provideLogicalChannelTemplates(templates: LogicalChannelTemplates): void;
  /**
   * Supply the storage the `sessions` suggested-job capabilities use. At most
   * one extension provides it; without one those capabilities are unavailable.
   */
  provideSuggestedJobs(store: SuggestedJobStore): void;
  /**
   * The provided templates, looked up when called, so the order of setup does
   * not matter; null when no enabled extension provides them.
   */
  logicalChannelTemplates(): LogicalChannelTemplates | null;
  /**
   * Whether another extension is enabled in this installation, for a feature
   * that only degrades without it. An unknown id throws, so a typo cannot read
   * as "disabled". A hard dependency is declared with `dependsOn` instead.
   */
  isExtensionEnabled(id: string): boolean;
}

export interface HostExtension<C extends HostCapabilityName = HostCapabilityName> {
  readonly id: string;
  readonly capabilities?: readonly C[];
  /**
   * Extensions this one calls into at run time beyond what composition can
   * see (service `requires` are checked on their own). Disabling one of them
   * while this extension stays enabled fails startup.
   */
  readonly dependsOn?: readonly string[];
  readonly monitoring?: boolean;
  readonly disabledWarning?: string;
  readonly whenDisabled?: () => void;
  readonly setup: (api: HostExtensionAPI<C>) => void;
}

export function defineHostExtension<const C extends HostCapabilityName = never>(extension: {
  readonly id: string;
  readonly capabilities?: readonly C[];
  readonly dependsOn?: readonly string[];
  readonly monitoring?: boolean;
  readonly disabledWarning?: string;
  readonly whenDisabled?: () => void;
  readonly setup: (api: HostExtensionAPI<C>) => void;
}): Readonly<HostExtension> {
  if (!extension.id || typeof extension.setup !== 'function') throw new Error('Invalid Host extension');
  const declared = extension.capabilities ?? [];
  for (const name of declared) {
    if (!(HOST_CAPABILITY_NAMES as readonly string[]).includes(name)) {
      throw new Error(`Host extension ${extension.id} declares unknown capability ${String(name)}`);
    }
  }
  if (new Set(declared).size !== declared.length) {
    throw new Error(`Host extension ${extension.id} declares a capability twice`);
  }
  const dependsOn = extension.dependsOn ?? [];
  if (dependsOn.includes(extension.id) || new Set(dependsOn).size !== dependsOn.length) {
    throw new Error(`Host extension ${extension.id} declares an invalid dependency list`);
  }
  return Object.freeze({
    ...extension,
    capabilities: Object.freeze([...declared]),
    ...(extension.dependsOn ? { dependsOn: Object.freeze([...dependsOn]) } : {}),
  }) as unknown as Readonly<HostExtension>;
}
