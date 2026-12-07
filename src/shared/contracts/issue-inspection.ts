export const INSPECTION_AGENT_GROUP = 'problem_inspector';
export const INSPECTION_FORMAT = 3;
export type InspectionPathStatus = 'ok' | 'broken' | 'misrecorded' | 'unknown';
export interface InspectionBasis {
  latestEventId: string;
  occurrenceCount: number;
  revision: string;
  format?: number;
}
export interface InspectionStepPath {
  steps: Array<{
    order: number;
    at?: string;
    component: string;
    module: string;
    label: string;
    action: string;
    status: InspectionPathStatus;
    evidence: string[];
  }>;
  edges: Array<{ from: number; to: number; label: string; status: InspectionPathStatus; evidence: string[] }>;
  after?: string;
}
export type InspectionScale = 'system' | 'module' | 'code';
export type InspectionNodeKind = 'actor' | 'module' | 'stage' | 'external' | 'store' | 'function';
export type InspectionNodeState = 'ok' | 'broken' | 'skipped';
export type InspectionLinkState = 'happened' | 'rejected' | 'skipped';
export interface InspectionNode {
  id: string;
  kind: InspectionNodeKind;
  name: string;
  note?: string;
  state: InspectionNodeState;
  group?: string;
  items?: Array<{ name: string; state: InspectionNodeState }>;
  rules?: Array<{ name: string; allowed: boolean; hit?: boolean }>;
  evidence: string[];
}
export interface InspectionLink {
  from: string;
  to: string;
  label?: string;
  state: InspectionLinkState;
  items?: string[];
  via?: string;
  break?: string;
  returns?: boolean;
  source: 'event' | 'code';
  evidence: string[];
}
export interface InspectionTimelineRow {
  name: string;
  cadence?: string;
  lastOkAt?: string;
  failingSince?: string;
  lastFailAt?: string;
  attempts?: string[];
}
export interface InspectionScaledPath {
  scale: InspectionScale;
  nodes: InspectionNode[];
  groups?: Array<{ id: string; name: string }>;
  links: InspectionLink[];
  timeline?: InspectionTimelineRow[];
  after?: string;
}
export type InspectionPath = InspectionStepPath | InspectionScaledPath;
export interface IssueInspection {
  issueKey: string;
  inspectedAt: string;
  basis: InspectionBasis;
  session: string;
  location: { summary: string; components: string[] };
  cause: { status: 'unknown' | 'partial' | 'known'; text: string; missing?: string };
  impact: string;
  pattern?: string;
  relatedWork: string[];
  action: { needed: boolean; text: string };
  evidence: string[];
  fieldEvidence: Record<string, string[]>;
  details?: string;
  mergedIssues?: Array<{ issueKey: string; title: string }>;
  path: InspectionPath;
}
export interface IssueInspectionRunInfo {
  automatic: boolean;
  model: string | null;
}
export interface IssueInspectionHistoryEntry extends IssueInspectionRunInfo {
  inspectedAt: string;
  summary: string;
}
export interface IssueInspectionView {
  latest: IssueInspection | null;
  latestBy: IssueInspectionRunInfo | null;
  history: IssueInspectionHistoryEntry[];
  run: {
    status: 'running' | 'failed' | 'completed';
    startedAt: string;
    finishedAt: string | null;
    error: string | null;
  } | null;
  newOccurrences: number;
}
