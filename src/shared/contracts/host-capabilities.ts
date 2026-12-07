import type Database from 'better-sqlite3';

import type { RenderOptions, RenderTarget } from '../headless-render/renderer.js';
import type { AgentGroup } from '../types.js';

export const TASK_STATUSES = ['pending', 'paused', 'processing', 'completed', 'failed'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export type SessionSelector =
  | { readonly kind: 'session'; readonly sessionId: string }
  | { readonly kind: 'backend' }
  | { readonly kind: 'isolated-run'; readonly runKey: string }
  | {
      readonly kind: 'logical-channel';
      readonly logicalChannelId: string;
      readonly messagingGroupId: string;
      readonly threadId: string | null;
    };

export interface ResolvedSession {
  readonly sessionId: string;
  readonly created: boolean;
}

export interface ChannelRoute {
  readonly platformId: string | null;
  readonly channelType: string | null;
  readonly threadId: string | null;
}

export interface PinnedRuntime {
  readonly runtimeRouteId: string;
}

export type TaskDedupe = 'task-id' | 'live-series' | 'none';

export interface RunTaskRequest {
  readonly session: SessionSelector;
  readonly id: string;
  readonly prompt: string;
  readonly script?: string | null;
  readonly processAfter: string;
  readonly recurrence?: string | null;
  readonly route?: ChannelRoute | null;
  readonly suppressResultText?: boolean;
  readonly extraContent?: Readonly<Record<string, unknown>>;
  readonly dedupe: TaskDedupe;
  readonly pinRuntime?: PinnedRuntime;
}

export interface RunTaskResult {
  readonly sessionId: string;
  readonly taskId: string;
  readonly created: boolean;
}

export interface TaskRow {
  readonly id: string;
  readonly seriesId: string | null;
  readonly status: string;
  readonly recurrence: string | null;
  readonly content: string;
}

export interface TaskListFilter {
  readonly seriesOrId?: string;
  readonly recurrence?: string;
  readonly statuses?: readonly TaskStatus[];
  readonly hasSeries?: boolean;
}

export interface ReviseTaskGuard {
  readonly expectedContent?: string;
  readonly statuses?: readonly TaskStatus[];
}

export interface TaskUpdate {
  prompt?: string;
  script?: string | null;
  recurrence?: string | null;
  processAfter?: string;
}

export type SuggestedJobStatus = 'pending' | 'accepted' | 'dismissed';

export interface SuggestedJobRow {
  id: string;
  blueprint_id: string | null;
  prompt: string;
  recurrence: string;
  dedup_key: string;
  status: SuggestedJobStatus;
  platform_id: string | null;
  channel_type: string | null;
  thread_id: string | null;
  created_at: string;
  resolved_at: string | null;
  resolved_task_id: string | null;
}

export interface ProposeSuggestedJobInput {
  id: string;
  blueprintId: string | null;
  prompt: string;
  recurrence: string;
  dedupKey: string;
  platformId: string | null;
  channelType: string | null;
  threadId: string | null;
}

export type ProposeSuggestedJobResult =
  | { outcome: 'proposed'; id: string }
  | { outcome: 'duplicate'; id: string; status: SuggestedJobStatus }
  | { outcome: 'dismissed-previously'; id: string }
  | { outcome: 'cap-reached'; pendingCount: number };

export type SuggestedJobDb = Pick<Database.Database, 'prepare'>;

export interface SuggestedJobStore {
  propose(db: SuggestedJobDb, input: ProposeSuggestedJobInput): ProposeSuggestedJobResult;
  get(db: SuggestedJobDb, suggestionId: string): SuggestedJobRow | undefined;
  accept(
    db: SuggestedJobDb,
    suggestionId: string,
    task: { readonly taskId: string; readonly processAfter: string },
    insertTask: (row: {
      id: string;
      processAfter: string;
      recurrence: string | null;
      platformId: string | null;
      channelType: string | null;
      threadId: string | null;
      content: string;
    }) => boolean,
  ): boolean;
  dismiss(db: SuggestedJobDb, suggestionId: string): number;
}

export interface AgentNotifyMessage {
  readonly id: string;
  readonly kind: string;
  readonly content: string;
  readonly route?: ChannelRoute | null;
  readonly sourceSessionId?: string | null;
  readonly authenticatedActorUserId?: string | null;
}

export interface AgentNotifyOptions {
  readonly wake?: boolean;
  readonly processAfter?: string;
  readonly trigger?: boolean;
  readonly onWritten?: () => void;
}

export interface OutboundMessage {
  readonly id: string;
  readonly kind: string;
  readonly platformId: string | null;
  readonly channelType: string | null;
  readonly threadId: string | null;
  readonly content: string;
  readonly inReplyTo?: string | null;
  readonly files?: readonly OutboundFileBytes[];
}

export interface OutboundFileBytes {
  readonly filename: string;
  readonly data: Buffer;
}

export interface SessionReplyRoute {
  readonly status: string;
  readonly route: ChannelRoute | null;
}

export interface DeliveryReceipt {
  readonly messageId: string;
  readonly platformMessageId?: string | null;
  readonly status: string;
  readonly deliveredAt: string | null;
}

export interface LiveRunTask {
  readonly sessionId: string;
  readonly taskId: string;
  readonly status: 'pending' | 'paused' | 'processing';
  readonly provider: string | null;
}

export interface HostAgentCapabilities {
  runTask(agentGroupId: string, request: RunTaskRequest): RunTaskResult;
  stopTask(agentGroupId: string, sessionId: string, taskId: string): void;
  cancelTask(agentGroupId: string, sessionId: string, taskIdOrSeries: string): number;
  pauseTask(agentGroupId: string, sessionId: string, taskIdOrSeries: string): number;
  resumeTask(agentGroupId: string, sessionId: string, taskIdOrSeries: string): number;
  updateTask(agentGroupId: string, sessionId: string, taskIdOrSeries: string, update: TaskUpdate): number;
  retireTaskSeries(agentGroupId: string, sessionId: string, seriesId: string): number;
  retireSeriesOutsideBackend(agentGroupId: string, seriesId: string): number;
  reviseTask(
    agentGroupId: string,
    sessionId: string,
    taskId: string,
    content: string,
    guard?: ReviseTaskGuard,
  ): boolean;
  initGroupFolder(group: AgentGroup): void;
  notify(
    agentGroupId: string,
    sessionId: string,
    message: AgentNotifyMessage,
    options?: AgentNotifyOptions,
  ): Promise<WriteResult>;
  wake(agentGroupId: string, sessionId: string, messageId?: string): Promise<boolean>;
  settlePendingMessages(
    agentGroupId: string,
    sessionId: string,
    filter: { readonly contentType: string; readonly exceptMessageId?: string },
  ): number;
}

export interface WriteResult {
  readonly messageId: string;
  readonly created: boolean;
}

export type ReplyMarkupButton =
  { readonly text: string; readonly data: string } | { readonly text: string; readonly disabled: true };

export interface ReplyMarkupEdit {
  readonly buttons: ReadonlyArray<ReadonlyArray<ReplyMarkupButton>>;
}

export interface HostMessageCapabilities {
  send(agentGroupId: string, sessionId: string, message: OutboundMessage): WriteResult;
  queued(agentGroupId: string, sessionId: string, messageId: string): boolean;
  userDmRoute(agentGroupId: string, userId: string, destinationPrefix: string): Promise<ChannelRoute | null>;
  receipt(agentGroupId: string, sessionId: string, messageIds: readonly string[]): DeliveryReceipt[];
  cancel(agentGroupId: string, sessionId: string, messageId: string, reason: string): 'cancelled' | 'already-delivered';
  editReplyMarkup(
    route: ChannelRoute,
    platformMessageId: string,
    markup: ReplyMarkupEdit,
  ): Promise<'edited' | 'unsupported'>;
}

export interface LogicalChannelInboundInput {
  readonly agentGroupId: string;
  readonly logicalChannelId: string;
  readonly actorUserId: string;
  readonly text: string;
  readonly origin: string;
  readonly requestId: string;
}

export type LogicalChannelInboundResult =
  | {
      readonly status: 'accepted';
      readonly messageId: string;
      readonly sessionId: string;
      readonly created: boolean;
      readonly route: { readonly channelType: string; readonly platformId: string; readonly threadId: string | null };
    }
  | { readonly status: 'no_channel' | 'no_binding' | 'forbidden' };

export interface HostLogicalChannelCapabilities {
  injectInbound(input: LogicalChannelInboundInput): Promise<LogicalChannelInboundResult>;
}

export interface SessionDestination {
  readonly name: string;
  readonly display_name: string | null;
  readonly type: 'channel' | 'agent';
  readonly channel_type: string | null;
  readonly platform_id: string | null;
  readonly agent_group_id: string | null;
}

export interface SessionChatTurn {
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly timestamp: string;
}

export interface InboundMessageStatus {
  readonly messageId: string;
  readonly status: 'pending' | 'processing' | 'completed' | 'failed' | 'missing';
}

export interface HostSessionQueries {
  listTasks(agentGroupId: string, sessionId: string, filter: TaskListFilter): TaskRow[];
  firstLiveTaskInRuns(agentGroupId: string, runKeyPrefix: string, taskIdPrefix: string): LiveRunTask | null;
  latestSenderUserId(agentGroupId: string, sessionId: string): string;
  replyRoute(agentGroupId: string, sessionId: string): SessionReplyRoute | null;
  inboundStatus(agentGroupId: string, sessionId: string, messageIds: readonly string[]): InboundMessageStatus[];
  peerOriginSession(
    agentGroupId: string,
    sessionId: string,
    inReplyTo: string | null,
    peerAgentGroupId: string,
  ): string | null;
  chatTurns(agentGroupId: string, sessionId: string): SessionChatTurn[];
  suggestedJob(agentGroupId: string, sessionId: string, suggestionId: string): SuggestedJobRow | null;
  recentChatContents(agentGroupId: string, sessionId: string, limit: number): string[];
  processingTasks(agentGroupId: string, sessionId: string): TaskRow[];
  processingClaimIds(agentGroupId: string, sessionId: string): string[];
  replyCount(agentGroupId: string, sessionId: string, inReplyTo: string): number;
  replies(agentGroupId: string, sessionId: string, inReplyTo: string): SessionReply[];
  proactiveSendsSince(agentGroupId: string, sessionId: string, sinceIso: string): number;
  inboundTurn(agentGroupId: string, sessionId: string, messageId: string): InboundTurnView | null;
}

export interface SessionReply {
  readonly id: string;
  readonly timestamp: string;
  readonly content: string;
}

export interface InboundTurnView {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly content: string;
  readonly route: ChannelRoute;
  readonly authority: { readonly actorUserId: string; readonly superseded: boolean } | null;
}

export interface HostSessionCapabilities {
  resolve(agentGroupId: string, selector: SessionSelector): ResolvedSession;
  replaceDestinations(agentGroupId: string, sessionId: string, destinations: readonly SessionDestination[]): boolean;
  proposeSuggestedJob(
    agentGroupId: string,
    sessionId: string,
    input: ProposeSuggestedJobInput,
  ): ProposeSuggestedJobResult;
  acceptSuggestedJob(
    agentGroupId: string,
    sessionId: string,
    suggestionId: string,
    task: { readonly taskId: string; readonly processAfter: string },
  ): boolean;
  dismissSuggestedJob(agentGroupId: string, sessionId: string, suggestionId: string): number;
  refreshRouting(agentGroupId: string, sessionId: string): void;
  readonly query: HostSessionQueries;
}

export interface HostStateCapabilities {
  dir(agentGroupId: string, key: string): string;
}

export interface HostBoardCapabilities {
  markDirty(view: string): void;
}

export interface HostRenderCapabilities {
  rasterize(target: RenderTarget, options?: RenderOptions): Promise<Buffer>;
}

export interface HostModelTurnRequest {
  readonly label: string;
  readonly runtime?: 'claude' | 'codex';
  readonly model: string;
  readonly reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh';
  readonly prompt: string;
  readonly schema: Record<string, unknown>;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly idleTimeoutMs?: number;
  readonly onMaxIdleMs?: (ms: number) => void;
  readonly onUsage?: (usage: HostModelTurnUsage) => void;
}

export interface HostModelTurnUsage {
  readonly inputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningOutputTokens: number | null;
}

export interface HostModelCapabilities {
  structuredTurn(agentGroupId: string, request: HostModelTurnRequest): Promise<unknown>;
}

export interface HostContainerCapabilities {
  buildGroupImage(agentGroupId: string): Promise<void>;
  restartGroup(agentGroupId: string, reason: string, wakeMessage?: string): number;
  restartSession(agentGroupId: string, sessionId: string, reason: string, wakeMessage?: string): void;
}

export interface HostExtensionCapabilities {
  readonly board: HostBoardCapabilities;
  readonly containers: HostContainerCapabilities;
  readonly render: HostRenderCapabilities;
  readonly models: HostModelCapabilities;
  readonly agent: HostAgentCapabilities;
  readonly messages: HostMessageCapabilities;
  readonly logicalChannels: HostLogicalChannelCapabilities;
  readonly sessions: HostSessionCapabilities;
  readonly state: HostStateCapabilities;
}
