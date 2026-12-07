import type { MessageRef } from '../i18n/messages.js';
import { defineHookSpec, type HookSpec } from './shared/hook-categories.js';

export { type ReplayDeclaration } from './shared/hook-categories.js';

export const HOST_HOOK_SPECS = Object.freeze({
  inbound: defineHookSpec({
    name: 'inbound',
    category: 'transform',
    async: true,
    timeoutMs: 30_000,
    rerun: 'may-rerun',
  }),
  before_wake: defineHookSpec({
    name: 'before_wake',
    category: 'transform',
    async: true,
    timeoutMs: 10_000,
    rerun: 'may-rerun',
  }),
  wake: defineHookSpec({
    name: 'wake',
    category: 'observer',
    async: true,
    timeoutMs: 10_000,
    rerun: 'may-rerun',
  }),
  channel_inbound_policy: defineHookSpec({
    name: 'channel_inbound_policy',
    category: 'directive',
    async: false,
    timeoutMs: null,
    rerun: 'may-rerun',
  }),
  channel_send_method: defineHookSpec({
    name: 'channel_send_method',
    category: 'transform',
    async: true,
    timeoutMs: 60_000,
    rerun: 'may-rerun',
  }),
  channel_callback: defineHookSpec({
    name: 'channel_callback',
    category: 'directive',
    async: true,
    timeoutMs: null,
    rerun: 'may-rerun',
  }),
  command: defineHookSpec({ name: 'command', category: 'directive', async: true, timeoutMs: null, rerun: 'may-rerun' }),
  interceptor: defineHookSpec({
    name: 'interceptor',
    category: 'directive',
    async: true,
    timeoutMs: null,
    rerun: 'may-rerun',
  }),
  sweep_phase: defineHookSpec({
    name: 'sweep_phase',
    category: 'observer',
    async: true,
    timeoutMs: null,
    rerun: 'may-rerun',
  }),
  sweep_job: defineHookSpec({
    name: 'sweep_job',
    category: 'observer',
    async: true,
    timeoutMs: null,
    rerun: 'may-rerun',
  }),
  router_policy: defineHookSpec({
    name: 'router_policy',
    category: 'gate',
    async: false,
    timeoutMs: null,
    rerun: 'read-only',
  }),
  approval_action: defineHookSpec({
    name: 'approval_action',
    category: 'directive',
    async: true,
    timeoutMs: null,
    rerun: 'may-rerun',
  }),
  response_handler: defineHookSpec({
    name: 'response_handler',
    category: 'directive',
    async: true,
    timeoutMs: null,
    rerun: 'may-rerun',
  }),
  delivery_action: defineHookSpec({
    name: 'delivery_action',
    category: 'directive',
    async: true,
    timeoutMs: null,
    rerun: 'declared',
  }),
  outbound_kind: defineHookSpec({
    name: 'outbound_kind',
    category: 'directive',
    async: true,
    timeoutMs: null,
    rerun: 'declared',
  }),
  delivery_policy: defineHookSpec({
    name: 'delivery_policy',
    category: 'directive',
    async: true,
    timeoutMs: null,
    rerun: 'may-rerun',
  }),
  complete_attempt: defineHookSpec({
    name: 'complete_attempt',
    category: 'observer',
    async: true,
    timeoutMs: null,
    rerun: 'at-least-once',
  }),
  container_config: defineHookSpec({
    name: 'container_config',
    category: 'transform',
    async: false,
    timeoutMs: null,
    rerun: 'per-start',
  }),
  instruction_fragment: defineHookSpec({
    name: 'instruction_fragment',
    category: 'transform',
    async: false,
    timeoutMs: null,
    rerun: 'per-start',
  }),
} satisfies Record<string, HookSpec>);

export type HostHookName = keyof typeof HOST_HOOK_SPECS;

export const WAKE_REASONS = ['inbound', 'sweep', 'notify', 'task', 'startup-replay'] as const;
export type WakeReason = (typeof WAKE_REASONS)[number];

export interface InboundDocument {
  readonly url: string;
  readonly title?: string;
  readonly content: string;
  readonly source: 'jina' | 'wechat_ua' | 'x_browser';
}

export interface InboundContent {
  readonly text: string;
  /**
   * Named hints carried with the row, such as `prefetched_urls`. The core adds
   * each as a top-level envelope field; a name the envelope already uses is
   * refused.
   */
  readonly hints: Readonly<Record<string, unknown>>;
  readonly documents: readonly InboundDocument[];
}

export interface InboundAttachmentView {
  readonly type: string;
  readonly name?: string;
  readonly data?: string;
  readonly local_path?: string;
}

export interface InboundHookContext {
  readonly agentGroupId: string;
  readonly sessionId: string;
  readonly messageId: string;
  readonly source: {
    readonly channelType: string;
    readonly platformId: string;
    readonly threadId: string | null;
    readonly messageId: string;
  };
  readonly attachments: readonly InboundAttachmentView[];
}

export interface InboundHook {
  readonly name: string;
  readonly timeoutMs?: number | null;
  readonly handle: (
    content: InboundContent,
    context: InboundHookContext,
  ) => InboundContent | undefined | Promise<InboundContent | undefined>;
}

export interface WakeContextEntry {
  readonly label: string;
  readonly text: string;
  readonly data?: unknown;
}

export interface WakeTarget {
  readonly messageId: string;
  readonly kind: string;
  readonly recurrence: string | null;
  readonly content: string;
  readonly route: {
    readonly platformId: string | null;
    readonly channelType: string | null;
    readonly threadId: string | null;
  };
  readonly turnText: () => string;
}

export interface BeforeWakeContext {
  readonly agentGroupId: string;
  readonly sessionId: string;
  readonly reason: WakeReason;
  readonly messageIds: readonly string[];
  readonly target: WakeTarget | null;
  readonly claimTurnId: () => string | null;
}

/**
 * `api.on('before_wake')`: transform, async, default bound 10 s, may rerun.
 * Runs after the message is written and before the container wakes, on every
 * wake path (routing, sweep, `notify`). It does not change the message; it
 * returns entries to add for this wake only (the chain passes the entries so
 * far). The core writes them, in extension order, as the target row's turn
 * context, replacing what an earlier run wrote. A handler with its own bound
 * may set `timeoutMs: null`.
 */
export interface BeforeWakeHook {
  readonly name: string;
  readonly timeoutMs?: number | null;
  readonly handle: (
    entries: readonly WakeContextEntry[],
    context: BeforeWakeContext,
  ) => readonly WakeContextEntry[] | undefined | Promise<readonly WakeContextEntry[] | undefined>;
}

export interface WakeObservation {
  readonly agentGroupId: string;
  readonly sessionId: string;
  readonly reason: WakeReason;
  readonly target: WakeTarget | null;
  readonly turnId: string | null;
  readonly turnIdAssigned: boolean;
  readonly entries: readonly WakeContextEntry[];
}

/**
 * `api.on('wake')`: observer, async, default bound 10 s, may rerun. Runs after
 * the core wrote the `before_wake` entries and before the container is woken.
 * For records about the wake (a trace), never for context.
 */
export interface WakeObserverHook {
  readonly name: string;
  readonly timeoutMs?: number | null;
  readonly handle: (observation: WakeObservation) => void | Promise<void>;
}

export interface ChannelInboundEvent {
  readonly channelType: string;
  readonly platformId: string;
  readonly threadId: string | null;
  readonly messageId: string;
  readonly senderId: string | null;
  readonly text: string;
  readonly isGroup: boolean;
}

export type ChannelInboundDecision =
  | { readonly decision: 'continue' }
  | { readonly decision: 'handled'; readonly reason: string; readonly reply?: string }
  | { readonly decision: 'refused'; readonly reason: string };

/**
 * `registerChannelInboundPolicy`: directive, synchronous, unbounded, may
 * rerun. A channel adapter asks the policies about each inbound event before
 * admission; the first policy that claims the event owns it.
 *
 * - `claims` is syntax only. The adapter journals a claimed event so that it
 *   is never replayed into an agent.
 * - `accepts` reads state, for example whether the sender is an owner. When it
 *   says no, the event is restored and admitted as ordinary traffic.
 * - `handle` runs inside the Host's atomic consumption of the event, so its
 *   writes and the event's terminal journal row commit together; it must be
 *   synchronous.
 *
 * A failure in `claims` is recorded and counts as not claimed, so the event
 * stays ordinary traffic. A failure in `accepts` or `handle` fails closed: the
 * adapter terminalizes the claimed event without routing it. Upstream name: `registerBridgeInboundPolicy`.
 */
export interface ChannelInboundPolicy {
  readonly name: string;
  readonly channelTypes?: readonly string[];
  readonly claims: (event: ChannelInboundEvent) => boolean;
  readonly accepts: (event: ChannelInboundEvent) => boolean;
  readonly handle: (event: ChannelInboundEvent) => ChannelInboundDecision;
}

export interface ChannelSendFile {
  readonly filename: string;
  readonly data: Uint8Array;
  readonly mimeType?: string;
}

export interface ChannelSendPlan {
  readonly method: string;
  readonly kind: string;
  readonly content: Readonly<Record<string, unknown>>;
  readonly files: readonly ChannelSendFile[];
}

export interface ChannelSendContext {
  readonly agentGroupId: string;
  readonly sessionId: string;
  readonly messageId: string;
  readonly channelType: string;
  readonly platformId: string;
  readonly threadId: string | null;
  readonly inReplyTo?: string | null;
  readonly controlsOnFinalPart: boolean;
  sendNotice(text: string): Promise<void>;
}

/**
 * `registerChannelSendMethod`: transform, async, default bound 60 s, may rerun
 * with delivery retries. Runs after `beforeChannelSend` and before the adapter
 * call. Return `undefined` to keep the plan; a failure keeps the previous plan.
 * A method whose own work is bounded may declare `timeoutMs: null`.
 */
export interface ChannelSendMethod {
  readonly name: string;
  readonly channelTypes?: readonly string[];
  readonly timeoutMs?: number | null;
  readonly handle: (
    plan: ChannelSendPlan,
    context: ChannelSendContext,
  ) => ChannelSendPlan | undefined | Promise<ChannelSendPlan | undefined>;
}

export type EventKindRecoveryDimension = 'agentGroupId' | 'sessionId' | 'taskId' | { readonly detail: string };

export interface EventKindRecovery {
  readonly recoveredBy?: { readonly kind: string; readonly dims: readonly EventKindRecoveryDimension[] };
  readonly resolvedReceipt?: boolean;
  readonly expireAfterDays: number;
  readonly nextStep: string;
  readonly nextStepMessage?: MessageRef;
}

export interface ExtensionEventKind {
  readonly kind: string;
  readonly description: string;
  readonly owner?: string;
  readonly issueSignature?: readonly EventKindSignatureField[];
  /**
   * How an issue of this kind leaves the board. Exactly one of `recovery` and
   * `successOnly` is set.
   */
  readonly recovery?: EventKindRecovery;
  readonly successOnly?: true;
  readonly warnAlertCooldownMs?: number;
}

export type EventKindSignatureField =
  string | { readonly detail: string; readonly whenEmpty: string } | { readonly scope: 'agentGroupId' | 'sessionId' };
