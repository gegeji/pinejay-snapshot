import type { WireMessageRef } from './runtime-board-wire.js';

export interface SessionReadError<F = unknown, S extends string = string> {
  source: S;
  message: string;
  failure?: F;
}

export interface SessionTurnEvidence {
  turnId: string;
  messageId: string;
  modelId: string | null;
  latencyMs?: number | null;
  outcome?: string | null;
  completedAt?: string | null;
  toolsTruncated?: boolean;
  toolCount?: number | null;
  tools: Array<{
    id: string;
    name: string;
    startedAt: string | null;
    input: unknown;
    output: unknown;
    status: 'success' | 'failure' | 'unknown';
  }> | null;
}

export interface SessionProcessingRow {
  message_id: string;
  status: string;
  status_changed: string;
}

export interface SessionCurrentToolRow {
  tool: string;
  startedAt: string;
  declaredTimeoutMs: number | null;
}

export interface SessionInboundRow {
  id: string;
  turn_id?: string | null;
  turnEvidence?: SessionTurnEvidence;
  seq: number | null;
  kind: string;
  timestamp: string;
  status: string;
  content: string;
  channel_type: string | null;
  series_id?: string | null;
  recurrence?: string | null;
  taskOutcome?: TurnTaskOutcome | null;
}

export interface SessionOutboundRow {
  id: string;
  in_reply_to: string | null;
  timestamp: string;
  kind: string;
  content: string;
  delivery_status: string | null;
  delivered_at: string | null;
  channel_type: string | null;
  content_truncated?: number;
}

export interface SessionDrawerSession {
  id: string;
  agentGroupId: string;
  status: 'active' | 'closed';
  containerStatus: 'running' | 'idle' | 'stopped';
  agentProvider: string | null;
  model: string | null;
  routeError: { reason: string; routeId: string | null } | null;
  createdAt: string;
  lastActive: string | null;
  sessionName: string;
  topicName: string | null;
  channelType: string | null;
  conversationTurnCount: number | null;
  todayTurnCount: number | null;
  scheduledTurnCount: number | null;
  todayScheduledTurnCount: number | null;
}

export interface SessionRef {
  id: string;
  agentGroupId: string;
}

export interface SessionDrawerResponse<F = unknown> {
  session: SessionDrawerSession | null;
  processing: SessionProcessingRow[];
  currentTool: SessionCurrentToolRow | null;
  outboundTruncated: boolean;
  recentInbound: SessionInboundRow[];
  recentOutbound: SessionOutboundRow[];
  readErrors: SessionReadError<F, 'inbound' | 'outbound' | 'central'>[];
}

export interface SessionConversationResponse<F = unknown> {
  session: SessionRef | null;
  inbound: SessionInboundRow[];
  outbound: SessionOutboundRow[];
  processing: SessionProcessingRow[];
  outboundTruncated: boolean;
  hasMore: boolean;
  nextCursor: string | null;
  readErrors: SessionReadError<F, 'inbound' | 'outbound' | 'central'>[];
}

export interface TranscriptPromptSection<M = WireMessageRef> {
  kind: 'permissions' | 'agent_instructions' | 'apps' | 'skills' | 'plugins' | 'developer' | 'unknown';
  title: string;
  titleMessage?: M;
  text: string;
}

export type TranscriptSemanticRecord<M = WireMessageRef> =
  | { type: 'reasoning_summary'; text: string }
  | {
      type: 'turn_started';
      turnId: string | null;
      startedAt: number | string | null;
      modelContextWindow: number | null;
      collaborationMode: string | null;
      data: Record<string, unknown>;
    }
  | {
      type: 'turn_context';
      turnId: string | null;
      cwd: string | null;
      workspaceRoots: string[];
      currentDate: string | null;
      timezone: string | null;
      approvalPolicy: string | null;
      sandboxPolicy: Record<string, unknown> | null;
      permissionProfile: Record<string, unknown> | null;
      model: string | null;
      reasoningEffort: string | null;
      collaborationMode: string | null;
      realtimeActive: boolean | null;
      summaryMode: string | null;
      data: Record<string, unknown>;
    }
  | {
      type: 'prompt_context';
      role: string;
      sections: TranscriptPromptSection<M>[];
    }
  | {
      type: 'environment_context';
      role: string;
      cwd: string | null;
      shell: string | null;
      currentDate: string | null;
      timezone: string | null;
      workspaceRoots: string[];
      permissionProfile: string | null;
      fileSystem: string | null;
      sourceText: string;
    }
  | {
      type: 'message_envelope';
      role: string;
      messageId: string | null;
      source: string | null;
      sender: string | null;
      messageTime: string | null;
      timezone: string | null;
    }
  | {
      type: 'mcp_tool_completed';
      callId: string | null;
      server: string | null;
      tool: string | null;
      arguments: unknown;
      durationMs: number | null;
      status: 'success' | 'failure' | 'unknown';
      result: unknown;
      data: Record<string, unknown>;
    }
  | {
      type: 'token_usage';
      requestId?: string | null;
      turnUsage?: Record<string, unknown> | null;
      lastUsage: Record<string, unknown> | null;
      totalUsage: Record<string, unknown> | null;
      modelContextWindow: number | null;
      rateLimits: Record<string, unknown> | null;
      data: Record<string, unknown>;
    }
  | {
      type: 'turn_completed';
      turnId: string | null;
      completedAt: number | string | null;
      durationMs: number | null;
      timeToFirstTokenMs: number | null;
      lastAgentMessage: string | null;
      data: Record<string, unknown>;
    }
  | {
      type: 'thread_settings';
      model: string | null;
      modelProvider: string | null;
      approvalPolicy: string | null;
      approvalsReviewer: string | null;
      permissionProfile: Record<string, unknown> | null;
      cwd: string | null;
      reasoningEffort: string | null;
      personality: string | null;
      collaborationMode: string | null;
      data: Record<string, unknown>;
    }
  | { type: 'context_compacted'; data: Record<string, unknown> }
  | {
      type: 'patch_applied';
      callId: string | null;
      turnId: string | null;
      success: boolean | null;
      status: string | null;
      stdout: string | null;
      stderr: string | null;
      changes: Record<string, unknown> | null;
      data: Record<string, unknown>;
    }
  | {
      type: 'web_search_completed';
      callId: string | null;
      query: string | null;
      action: Record<string, unknown> | null;
      data: Record<string, unknown>;
    }
  | {
      type: 'session_metadata';
      sessionId: string | null;
      cwd: string | null;
      originator: string | null;
      cliVersion: string | null;
      source: string | null;
      modelProvider: string | null;
      historyMode: string | null;
      contextWindow: Record<string, unknown> | null;
      baseInstructions: unknown;
      data: Record<string, unknown>;
    }
  | {
      type: 'world_state';
      full: boolean | null;
      state: Record<string, unknown> | null;
      data: Record<string, unknown>;
    }
  | {
      type: 'compaction_snapshot';
      message: string | null;
      replacementHistory: unknown[];
      windowId: number | string | null;
      hasEncryptedContent: boolean;
      data: Record<string, unknown>;
    }
  | ModelRequestSemantic
  | { type: 'unknown'; recordType: string; data: Record<string, unknown> };

export type ModelRequestSemantic =
  | {
      type: 'model_request_shape';
      shapeHash: string | null;
      systemText: string;
      systemBytes: number;
      toolNames: string[];
      data: Record<string, unknown>;
    }
  | {
      type: 'model_request_message';
      hash: string | null;
      role: string | null;
      text: string;
      data: Record<string, unknown>;
    }
  | {
      type: 'model_request';
      requestId: string | null;
      model: string | null;
      shapeHash: string | null;
      messageHashes: string[];
      messageCount: number;
      keep: number | null;
      data: Record<string, unknown>;
    }
  | {
      type: 'model_retry';
      status: number | null;
      message: string | null;
      attempt: number | null;
      maxRetries: number | null;
      retryInMs: number | null;
      data: Record<string, unknown>;
    };

export interface TranscriptItem<M = WireMessageRef> {
  id?: string;
  source?: string;
  providerTurnId?: string | null;
  kind: 'user_message' | 'agent_message' | 'tool_call' | 'other';
  timestamp: string | null;
  text?: string;
  messageData?: unknown;
  tool?: {
    name: string;
    callId: string | null;
    arguments: string;
    argumentsValue?: unknown;
    output: string | null;
    outputValue?: unknown;
    status?: 'success' | 'failure' | 'unknown';
    durationMs?: number | null;
  };
  semantic?: TranscriptSemanticRecord<M>;
  truncated?: boolean;
  raw?: string;
}

export interface TranscriptSkipped {
  encryptedReasoning: number;
}

export interface SessionTranscriptResponse<M = WireMessageRef, F = unknown> {
  session: SessionRef | null;
  items: TranscriptItem<M>[];
  skipped: TranscriptSkipped;
  files: string[];
  hasMore: boolean;
  nextCursor: string | null;
  readErrors: SessionReadError<F>[];
}

export interface TurnTaskOutcome {
  status: 'completed' | 'failed' | 'cancelled' | 'unknown' | null;
  empty: boolean;
  durationMs: number | null;
  filesChanged: number;
  messagesSent: number;
}

export interface TurnUsageRecord {
  usageUuid: string;
  createdAt: string;
  provider: string | null;
  modelId: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  newInputTokens: number | null;
  reasoningTokens: number | null;
  costUsd: number | null;
  costEstimated: boolean;
}

export interface SessionTurnTrace<M = WireMessageRef> {
  items: TranscriptItem<M>[];
  omittedItems: number;
  partial: boolean;
  unavailable: ClaudeTraceUnavailable | null;
}

export type ClaudeTraceUnavailable = 'claude_unreadable' | 'claude_unattributed';

export type CheckRunConversationSource = 'session' | 'archive';

export type CheckRunConversationReason = 'rule_run' | 'reclaimed_before_archive' | 'no_records' | 'archive_unreadable';

export interface CheckRunConversationResponse<M = WireMessageRef, F = unknown> {
  source: CheckRunConversationSource | null;
  reason: CheckRunConversationReason | null;
  items: TranscriptItem<M>[];
  skipped: TranscriptSkipped;
  files: string[];
  omittedItems: number;
  readErrors: SessionReadError<F>[];
  sharedSession: boolean;
}

export interface SessionClaudeTraceSummary {
  files: number;
  missing: number;
  unattributed: number;
}

export interface SessionTurn<M = WireMessageRef> {
  number: number;
  inbound: SessionInboundRow;
  outbound: SessionOutboundRow[];
  mergedInto: string | null;
  trace: SessionTurnTrace<M>;
  usage: TurnUsageRecord[];
}

export interface SessionTurnPage<M = WireMessageRef, F = unknown> {
  session: SessionRef | null;
  totalTurns: number | null;
  turns: SessionTurn<M>[];
  standalone: SessionOutboundRow[];
  processing: SessionProcessingRow[];
  outboundTruncated: boolean;
  trace: {
    files: string[];
    encryptedReasoning: number;
    unbound: TranscriptItem<M>[];
    omittedUnbound: number;
    readErrors: SessionReadError<F>[];
    claude: SessionClaudeTraceSummary | null;
  };
  hasMore: boolean;
  nextCursor: string | null;
  readErrors: SessionReadError<F, 'inbound' | 'outbound' | 'central' | 'trace'>[];
}

export interface SessionLogsResult<F = unknown> {
  lines: string[];
  readErrors: SessionReadError<F>[];
}

export interface SessionLogsResponse<F = unknown> extends SessionLogsResult<F> {
  session: SessionRef | null;
}

export interface UsageBreakdownRow {
  key: string;
  label: string;
  value: number;
}

export interface SessionUsageTotal {
  tokensIn: number;
  tokensOut: number;
  costUsd: number | null;
  costEstimated: boolean;
  turnCount: number;
}

export interface LedgerSessionUsageTurn {
  usageUuid: string;
  turnId: string | null;
  createdAt: string;
  kind: string | null;
  provider: string | null;
  modelId: string | null;
  modelIds: string[];
  tokensIn: number | null;
  tokensOut: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costUsd: number | null;
  costEstimated: boolean;
  breakdown: UsageBreakdownRow[];
}

export interface LedgerSessionUsageResult<F = unknown> {
  turns: LedgerSessionUsageTurn[];
  hasMore: boolean;
  nextCursor: string | null;
  total: SessionUsageTotal;
  readError: string | null;
  readFailure?: F;
}
