export const CANONICAL_BRANCH = 'main';
export const LAUNCHD_PLIST = `${process.env.HOME ?? ''}/Library/LaunchAgents/com.nanoclaw.plist`;

export type Severity = 'pass' | 'warning' | 'block';

export interface WorkflowResult {
  ok: boolean;
  severity: Severity;
  reason: string;
  nextAction?: string;
  details?: Record<string, unknown>;
}

export type TopicStatus = 'claimed' | 'active' | 'integrating' | 'blocked' | 'closed';

const topicStatuses = new Set<TopicStatus>(['claimed', 'active', 'integrating', 'blocked', 'closed']);

export function isTopicStatus(value: string): value is TopicStatus {
  return topicStatuses.has(value as TopicStatus);
}

export interface TopicRecord {
  slug: string;
  status: TopicStatus;
  branch: string;
  worktree: string | null;
  plan: string | null;
  scope: string[];
  startedAt: string;
  closePlan: string | null;
}

export interface TopicsState {
  topics: TopicRecord[];
}

export type PatchStatus = 'same-patch' | 'rewritten' | 'merged' | 'skipped' | 'pending';

export interface IntegrationCommitRecord {
  sourceSha: string;
  subject: string;
  patchStatus: PatchStatus;
  reason: string | null;
}

export interface IntegrationRecord {
  source: string;
  target: string;
  startedAt: string;
  mergeBase: string;
  status: 'open' | 'closed';
  commits: IntegrationCommitRecord[];
}

export interface IntegrationsState {
  integrations: IntegrationRecord[];
}

export interface SessionRecord {
  id: string;
  tool: 'claude' | 'codex' | 'other';
  cwd: string;
  branch: string;
  topic: string | null;
  intent: string;
  heartbeatAt: string;
}

export interface SessionsState {
  sessions: SessionRecord[];
}

export function emptyTopicsState(): TopicsState {
  return { topics: [] };
}

export function emptyIntegrationsState(): IntegrationsState {
  return { integrations: [] };
}

export function emptySessionsState(): SessionsState {
  return { sessions: [] };
}
