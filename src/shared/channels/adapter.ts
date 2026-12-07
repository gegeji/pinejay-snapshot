export interface ChannelSetup {
  /**
   * Persist a minimal receipt before an adapter performs attachment downloads
   * or other network work needed to build the full inbound message. The later
   * onInbound call uses the same message id and enriches the routed copy.
   */
  onInboundObserved?(platformId: string, threadId: string | null, message: InboundMessage): void;

  /**
   * Run an adapter-local consume decision and its terminal journal write in one
   * synchronous host-owned transaction. The adapter supplies local work only;
   * it never receives the database handle. A not-intercepted result releases
   * the receipt for normal routing; intercepted and rejected results commit it
   * terminal so a recognized control command never reaches an agent.
   */
  consumeInboundAtomically?<T extends AtomicInboundConsumeOutcome>(
    platformId: string,
    threadId: string | null,
    message: InboundMessage,
    consume: () => T,
  ): T | { kind: 'already-consumed' };

  /**
   * Wait until host startup has finished, or return false when shutdown wins.
   * Adapter-local commands and callbacks that bypass onInbound must call this
   * before changing local state or acknowledging the platform.
   */
  waitForHostReady?(): Promise<boolean>;

  /**
   * Mark an already-observed message terminal when an adapter intentionally
   * consumes it without routing it to an agent (for example a pairing code).
   */
  completeInboundWithoutRouting?(platformId: string, threadId: string | null, message: InboundMessage): void;

  /**
   * Called when an inbound message arrives from the platform.
   *
   * Durability contract: the host
   * implementation writes a durable inbound_journal row SYNCHRONOUSLY before any await
   * and registers the routing promise for the shutdown drain. Adapters should call this
   * as the FIRST effect on message receipt (so a crash can't lose the receipt) and
   * `return`/`await` the returned promise where the underlying SDK awaits the listener,
   * so routing joins the drain. Returning the promise is harmless where the SDK does
   * not await (e.g. WeChat's EventEmitter.emit) — the journal write already happened.
   */
  onInbound(platformId: string, threadId: string | null, message: InboundMessage): void | Promise<void>;

  onInboundEvent(event: InboundEvent): void | Promise<void>;

  onMetadata(platformId: string, name?: string, isGroup?: boolean): void;

  onAction(
    questionId: string,
    selectedOption: string,
    userId: string,
  ): ChannelActionDisposition | Promise<ChannelActionDisposition>;

  /**
   * Join adapter-specific asynchronous callbacks to the host shutdown wait.
   * For example, Telegram feedback buttons do database/UI work without using
   * the generic question-response callback above.
   */
  trackWork?<T>(work: Promise<T>): Promise<T>;
}

export type ChannelActionDisposition = 'acknowledge' | 'claimed-without-ack';

export type AtomicInboundConsumeOutcome = { kind: 'intercepted' } | { kind: 'rejected' } | { kind: 'not-intercepted' };

export interface DeliveryAddress {
  channelType: string;
  platformId: string;
  threadId: string | null;
}

export interface InboundEvent {
  channelType: string;
  platformId: string;
  threadId: string | null;
  message: {
    id: string;
    kind: 'chat' | 'chat-sdk';
    content: string;
    timestamp: string;
    isMention?: boolean;
    replayDisposition?: 'discard';
  };
  replyTo?: DeliveryAddress;
}

export interface InboundMessage {
  id: string;
  kind: 'chat' | 'chat-sdk';
  content: unknown;
  timestamp: string;
  isMention?: boolean;
  replayDisposition?: 'discard';
}

export interface OutboundFile {
  filename: string;
  data: Buffer;
  mimeType?: string;
}

export interface OutboundMessage {
  kind: string;
  content: unknown;
  files?: OutboundFile[];
}

export interface PlatformCallPart {
  kind: string;
  content: string;
  files?: OutboundFile[];
}

/**
 * Host-owned receipt boundary for real platform calls made inside deliver().
 *
 * A plain adapter that never asks for this controller remains one atomic host
 * delivery. An adapter that uses it must route EVERY externally-visible call
 * in that deliver() invocation through send(): otherwise the host cannot know
 * whether an unwrapped call succeeded before a later wrapped call failed.
 */
export interface PlatformCallReceiptController {
  send(part: PlatformCallPart, call: () => Promise<string | undefined>): Promise<string | undefined>;
}

export function sendPlatformCallWithReceipt(
  controller: PlatformCallReceiptController | undefined,
  part: PlatformCallPart,
  call: () => Promise<string | undefined>,
): Promise<string | undefined> {
  return controller ? controller.send(part, call) : call();
}

export interface ConversationInfo {
  platformId: string;
  name: string;
  isGroup: boolean;
}

export interface ChannelAdapter {
  name: string;
  channelType: string;

  supportsThreads: boolean;

  setup(config: ChannelSetup): Promise<void>;
  /**
   * Stop every inbound entry point without disabling outbound delivery.
   *
   * Shutdown uses this before the final outbox drain: no new messages may
   * enter, while deliver() must remain usable until teardown(). Optional only
   * for third-party adapters and lightweight test doubles written before this
   * lifecycle split; every adapter shipped in this repository implements it.
   */
  stopAccepting?(): Promise<void> | void;
  teardown(): Promise<void>;
  isConnected(): boolean;

  deliver(
    platformId: string,
    threadId: string | null,
    message: OutboundMessage,
    receiptController?: PlatformCallReceiptController,
  ): Promise<string | undefined>;

  setTyping?(platformId: string, threadId: string | null): Promise<void>;

  streamingMode?(platformId: string, threadId: string | null): StreamingMode;
  /** Shows the newest state of the turn. Failures come back as a result, never as a throw. */
  /** `signal` aborts when the host gives up on the request; the adapter must not keep it on the wire. */
  updatePreview?(target: PreviewTarget, content: PreviewContent, signal?: AbortSignal): Promise<PreviewResult>;
  closePreview?(target: PreviewTarget, outcome: PreviewOutcome): Promise<void>;
  syncConversations?(): Promise<ConversationInfo[]>;
  editReplyMarkup?(
    platformId: string,
    threadId: string | null,
    platformMessageId: string,
    buttons: ReadonlyArray<ReadonlyArray<{ text: string; data: string } | { text: string; disabled: true }>>,
  ): Promise<void>;

  /**
   * Subscribe the bot to a thread so follow-up messages route via the
   * platform's "subscribed message" path (onSubscribedMessage in Chat SDK).
   * Called by the router when a mention-sticky wiring first engages in a
   * thread. Idempotent: calling twice on the same thread is a no-op.
   *
   * Platforms without a subscription concept can omit this; the router
   * treats absence as a no-op.
   */
  subscribe?(platformId: string, threadId: string): Promise<void>;

  openDM?(userHandle: string): Promise<string>;
}

export type StreamingMode = 'draft' | 'edit' | 'none';
export type PreviewOutcome = 'ended';
export interface PreviewTarget {
  platformId: string;
  threadId: string | null;
  turnId: string;
}
export interface PreviewTool {
  id: string;
  name: string;
  status: 'running' | 'ok' | 'failed';
  detail?: string;
}
export interface PreviewContent {
  turnId: string;
  seq: number;
  tools: PreviewTool[];
  elapsedMs: number;
}
export type PreviewResult = { ok: true } | { ok: false; permanent: boolean; reason: string; retryAfterMs?: number };

export type ChannelAdapterFactory = () => ChannelAdapter | Promise<ChannelAdapter> | null;

export type ChannelLengthUnit = 'utf16' | 'codepoint' | 'utf8-byte';

export interface ChannelCapabilities {
  maxMessageLength: number;
  lengthUnit: ChannelLengthUnit;
}

export interface ChannelRegistration {
  factory: ChannelAdapterFactory;
  containerConfig?: {
    mounts?: Array<{ hostPath: string; containerPath: string; readonly: boolean }>;
    env?: Record<string, string>;
  };
  capabilities?: ChannelCapabilities;
}
