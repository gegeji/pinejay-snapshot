import type { RuntimeEventSeverity } from './runtime-event-kinds.js';
import type { RuntimeTaskStatus } from './runtime-task-status.js';

export interface WireMessageRef {
  readonly key: string;
  readonly params: unknown;
}

export interface ReadError {
  sessionId: string;
  source: 'inbound' | 'outbound' | 'heartbeat';
  message: string;
}

export type RuntimeLane = 'upcoming' | 'due' | 'running' | 'completed' | 'failed' | 'paused';

export interface EventView {
  id: string;
  kind: string;
  severity: RuntimeEventSeverity;
  occurredAt: string;
  agentGroupId: string | null;
  sessionId: string | null;
  taskId: string | null;
  causationId: string | null;
  summary: string;
  detail: Record<string, unknown>;
}

/**
 * Problem lifecycle states:
 *
 *   firing    — unresolved failure, recovery condition not met, within TTL.
 *   resolved  — a later recovery signal was witnessed; regresses to `firing`
 *               if the same signature recurs.
 *   expired   — no recovery signal and no recurrence within the kind's TTL.
 *   silenced  — an operator ack is active; overrides whatever the above would
 *               otherwise compute, and re-evaluates once it expires.
 *   routine   — every occurrence in the group is severity 'info'.
 */
export type IssueState = 'firing' | 'resolved' | 'expired' | 'silenced' | 'routine';

export interface IssueStageView<M = WireMessageRef> {
  id: string;
  label: string;
  labelMessage?: M;
  detail: string | null;
  detailMessage?: M;
  state: 'complete' | 'failed' | 'blocked' | 'pending';
}

export interface IssueOutcomeLink {
  eventId: string;
  occurredAt: string;
  label: string;
  verdict: string | null;
}

export interface IssueEvidenceView<M = WireMessageRef> {
  raw: string | null;
  execution: string | null;
  executionMessage?: M;
  executionTooltip?: string | null;
  magnitude: string | null;
  causeChain: string[];
}

export interface IssueAgentGroupCount {
  agentGroupId: string;
  occurrenceCount: number;
}

export interface IssueGroupView<M = WireMessageRef> {
  issueKey: string;
  keyVersion: 1;
  title: string;
  diagnosis: string;
  impact: string | null;
  recommendation: string | null;
  titleMessage?: M;
  diagnosisMessage?: M;
  impactMessage?: M;
  recommendationMessage?: M;
  peakSeverity: RuntimeEventSeverity;
  latestSeverity: RuntimeEventSeverity;
  state: IssueState;
  stateReason:
    | 'unresolved_failure'
    | 'recovered_signal'
    | 'expired_no_recurrence'
    | 'ack_active'
    | 'routine_activity'
    | 'retention_limited';
  occurrenceCount: number;
  occurrenceCountsByAgentGroup: IssueAgentGroupCount[];
  firstSeenAt: string;
  lastSeenAt: string;
  latestEventId: string;
  affectedAgentGroupIds: string[];
  activeAgentGroupIds: string[];
  affectedSessionIds: string[];
  affectedTaskIds: string[];
  stages: IssueStageView<M>[];
  latestSuccessfulOutcome: IssueOutcomeLink | null;
  nextStep: string | null;
  nextStepMessage?: M;
  owner: string | null;
  silencedUntil: string | null;
  silencedReason: string | null;
  evidence: IssueEvidenceView<M>;
  occurrences: EventView[];
}

export interface IssuesResponse<M = WireMessageRef> {
  issues: IssueGroupView<M>[];
  routineEventCount: number;
  ownerFacet: { owner: string; count: number }[];
  /** False means the bounded retained-event scan was truncated. */
  complete: boolean;
  scannedEventCount: number;
  resolvedIssueKey: string | null;
}

export type SessionHealthStatus = 'running' | 'idle' | 'stuck' | 'error' | 'dormant';

export interface SessionHealthCounts {
  pendingDue: number;
  pendingFuture: number;
  processing: number;
  retrying: number;
  failed: number;
}

export interface SessionHeartbeatView {
  exists: boolean;
  mtime: string | null;
  stale: boolean;
  incarnationId?: string;
}

export interface SessionCurrentToolView {
  tool: string;
  startedAt: string;
  declaredTimeoutMs: number;
}

export interface SessionView {
  id: string;
  agentGroupId: string;
  displayName: string;
  sessionName: string;
  topicName: string | null;
  channelType: string | null;
  containerStatus: 'running' | 'idle' | 'stopped';
  lastActive: string | null;
  healthStatus: SessionHealthStatus;
  health: SessionHealthCounts;
  lastError: string | null;
  heartbeat: SessionHeartbeatView;
  currentTool?: SessionCurrentToolView;
}

export interface TaskView {
  id: string;
  seriesId: string | null;
  rawStatus: string;
  sessionId: string;
  agentGroupId: string;
  agentName: string;
  lane: RuntimeLane;
  status: RuntimeTaskStatus;
  processAfter: string | null;
  recurrence: string | null;
  tries: number;
  prompt: string;
  domain?: string | null;
  kind?: string | null;
  displayTitle?: string | null;
  auditReportId?: string | null;
  auditOutcome?: 'clean' | 'findings' | 'insufficient_evidence' | null;
  auditSeverity?: string | null;
  auditFindingCount?: number | null;
  auditPrimaryFinding?: string | null;
  auditGovernanceReviewStatus?:
    | 'awaiting_decision'
    | 'revision_reason_pending'
    | 'revision_requested'
    | 'reopened'
    | 'superseded'
    | 'approved'
    | 'rejected'
    | null;
  auditGovernanceExecutionStatus?:
    'not_started' | 'applying' | 'applied' | 'partial_failed' | 'blocked' | 'unknown' | null;
  auditSubmissionStatus?: 'processing' | 'accepted' | 'rejected' | 'platform_failed' | null;
  auditSubmissionErrorCode?: string | null;
  auditSubmissionError?: string | null;
  auditSubmissionAt?: string | null;
  processingSince: string | null;
  updatedAt: string;
  lastError: string | null;
}

export interface AgentGroupView {
  id: string;
  name: string;
  folder: string;
  archived: boolean;
}

export type EdgeEntityKind = 'event' | 'session' | 'task' | 'agent_group';
export type EdgeRelation = 'caused_by' | 'belongs_to' | 'targets' | 'spawned_by';

export interface Edge {
  from: { kind: EdgeEntityKind; id: string };
  to: { kind: EdgeEntityKind; id: string };
  rel: EdgeRelation;
}

export interface RuntimeBoardSummary {
  incidents: Record<RuntimeEventSeverity, number>;
  sessions: {
    running: number;
    idle: number;
    stuck: number;
    error: number;
    dormant: number;
    active: number;
    attention: number;
    total: number;
  };
  tasks: { running: number; due: number; upcoming: number; failed: number; paused: number; completed: number };
  readErrors: number;
}

export interface UsageRollup {
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  costKnown: boolean;
  estimatedCostUsd: number;
  turnCount: number;
}

export interface UsageByActor extends UsageRollup {
  actor: string;
}

export interface RuntimeBoardUsage {
  windowHours: number;
  total: UsageRollup;
  byActor: UsageByActor[];
  readError: string | null;
}

export interface RuntimeBoardSnapshotV2 {
  generatedAt: string;
  schemaVersion: 2;
  entities: {
    agentGroups: AgentGroupView[];
    sessions: SessionView[];
    tasks: TaskView[];
  };
  events: EventView[];
  edges: Edge[];
  summary: RuntimeBoardSummary;
  usage: RuntimeBoardUsage;
  readErrors: ReadError[];
}

export interface ShellTaskRef {
  sessionId: string;
  agentGroupId: string;
  seriesId: string | null;
  status: RuntimeTaskStatus;
  kind: string | null;
  labelSource: 'prompt' | 'agent' | 'id';
}

export interface RuntimeBoardShellSnapshot {
  generatedAt: string;
  schemaVersion: 2;
  view: 'shell';
  entities: {
    agentGroups: AgentGroupView[];
    sessions: SessionView[];
  };
  taskLabels: Record<string, string>;
  taskRefs: Record<string, ShellTaskRef>;
  summary: RuntimeBoardSummary;
  usage: RuntimeBoardUsage;
  readErrors: ReadError[];
}

export interface EventsResponse {
  events: EventView[];
  hasMore: boolean;
  nextSince: string | null;
  /**
   * Second half of the backward-paging cursor — the last event's `id`. Echo it
   * back as `beforeId` alongside `before=nextSince` and paging is exact; send
   * `before` alone and the query layer falls back to its inclusive bound, which
   * skips tie-group siblings once a single `occurred_at` fills a whole page.
   */
  nextBeforeId: string | null;
  /**
   * Exact count of events matching the filters within `since`, ignoring
   * `limit` and the paging cursor. Present only when the request sends
   * `count=1`.
   */
  total?: number;
}

export interface RuntimeNowContainer {
  name: string;
  sessionId: string | null;
  group: string | null;
}

export interface RuntimeNowSnapshot {
  sampledAt: string | null;
  containers: {
    running: number | null;
    list: RuntimeNowContainer[] | null;
  };
  resources: {
    hostRssMb: number | null;
    cpuLoad1m: number | null;
    dbSizeMb: number | null;
    dataDirMb: number | null;
  };
  sessions: {
    active: number | null;
    running: number | null;
  };
  cost: {
    todayUsd: number | null;
    todayTokens: number | null;
  };
}
