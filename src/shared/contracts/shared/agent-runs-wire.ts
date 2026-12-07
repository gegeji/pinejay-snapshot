export const SOUL_WAKE_SOURCES = [
  'mail',
  'nmem-threads',
  'chronicle-fragments',
  'lasting-issue',
  'waiting-for-user',
  'hermes-review',
] as const;
export type SoulWakeSource = (typeof SOUL_WAKE_SOURCES)[number];

export const SOUL_READ_KINDS = [
  'nmem-thread',
  'nmem-memory',
  'email',
  'chronicle-fragment',
  'issue',
  'approval',
  'check-request',
  'hermes-review',
] as const;
export type SoulReadKind = (typeof SOUL_READ_KINDS)[number];

export const SOUL_JUDGEMENT_REASONS = [
  'sent',
  'not-urgent',
  'already-known',
  'unrelated',
  'notification',
  'quiet-hours',
  'daily-limit',
  'rate-limited',
] as const;
export type SoulJudgementReason = (typeof SOUL_JUDGEMENT_REASONS)[number];

export interface SoulWakeSourceEntry {
  source: SoulWakeSource;
  count: number;
  origins: Record<string, number>;
}

export interface SoulJudgementBasis {
  kind: SoulReadKind;
  id: string;
  label: string;
}

export interface SoulReadCall {
  tool: string;
  calls: number;
  failed: number;
}

export interface SoulJudgement {
  decision: 'sent' | 'not-sent';
  reason: SoulJudgementReason;
  note: string;
  basis: SoulJudgementBasis[];
  read: Partial<Record<SoulReadKind, number>>;
  calls: SoulReadCall[];
}

export interface SoulWakeRun {
  sources: SoulWakeSourceEntry[];
  decision: 'sent' | 'not-sent' | 'failed' | null;
  judgement: SoulJudgement | null;
  sent: number;
  failureReason: string | null;
}

export type AgentRunSourceKind = 'scheduled' | 'one-off' | 'from-conversation' | 'background' | 'soul-wake';

export type AgentRunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';

export interface AgentRunRow {
  id: string;
  sessionId: string;
  taskId: string | null;
  seriesId: string | null;
  startedAt: string;
  endedAt: string | null;
  source: {
    kind: AgentRunSourceKind;
    title: string | null;
    fromSessionId: string | null;
    fromSessionName: string | null;
  };
  status: AgentRunStatus;
  failureReason: string | null;
  currentStep: string | null;
  turns: number;
  durationMs: number | null;
  costUsd: number | null;
  costEstimated: boolean;
  soul: SoulWakeRun | null;
}

export type AgentRunSegment = 'all' | 'failed' | 'running' | 'sent' | 'not-sent';

export interface AgentRunsResponse {
  agentGroupId: string;
  windowDays: number;
  counts: Partial<Record<AgentRunSegment, number>>;
  sources: Array<{ key: string; label: string | null; count: number }>;
  rows: AgentRunRow[];
  nextBefore: string | null;
  remaining: number;
  soulQuota: { sentToday: number; limit: number } | null;
  nextScheduled: { title: string | null; at: string } | null;
  readErrors: Array<{ source: string; message: string }>;
}
