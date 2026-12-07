import type { ProductFailure } from '../../shared/i18n/product-errors.js';
import type { BoardStage, PlannedStage, StageFlag } from './stages.js';

export const itemStatuses = [
  'proposed',
  'deferred',
  'designed',
  'ready',
  'implementing',
  'awaiting-verification',
  'verifying',
  'awaiting-confirmation',
  'awaiting-integration',
  'follow-up',
  'done',
  'withdrawn',
  'absorbed',
] as const;
export type ItemStatus = (typeof itemStatuses)[number];
export const terminalStatuses = ['done', 'withdrawn', 'absorbed'] as const satisfies readonly ItemStatus[];
export const conditionChecks = ['code', 'production', 'user'] as const;
export type ConditionCheck = (typeof conditionChecks)[number];
export const conditionStates = ['open', 'met', 'transferred', 'waived'] as const;
export type ConditionState = (typeof conditionStates)[number];
export interface DelegatedOrigin {
  channel: 'delegated';
  authorizedBy: string;
  by: string;
}
export interface ConditionEvidence {
  text: string;
  by: string;
  at: string;
  revision: string | null;
  via?: string;
  origin?: WorkItemApproval['origin'] | DelegatedOrigin;
  carriedFrom?: string;
}
export interface AcceptanceCondition {
  id: string;
  text: string;
  check: ConditionCheck;
  label?: string;
  notBefore?: string;
  via?: string;
  state: ConditionState;
  evidence?: ConditionEvidence;
  transferredTo?: { item: string; condition: string; reason: string; by: string; at: string };
  transferredFrom?: { item: string; condition: string };
  waiver?: { reason: string; by: string; at: string; authorizedBy?: string };
}
export type ConditionInput =
  | string
  | (Pick<AcceptanceCondition, 'text'> & Partial<Pick<AcceptanceCondition, 'check' | 'notBefore' | 'via' | 'label'>>);
export const pauseKinds = ['waiting-user', 'waiting-external', 'waiting-item'] as const;
export type PauseKind = (typeof pauseKinds)[number];
export interface WorkItemPause {
  kind: PauseKind;
  reason: string;
  since: string;
  by: string;
  item?: string;
  expectedBy?: string;
}
export const withdrawalKinds = ['obsolete', 'mistaken', 'abandoned', 'duplicate'] as const;
export type WithdrawalKind = (typeof withdrawalKinds)[number];
export const itemKinds = ['feature', 'bug', 'debt', 'test-failure', 'mainline'] as const;
export type ItemKind = (typeof itemKinds)[number];
export interface WorkItemDesign {
  size: 'small' | 'large';
  brief?: string;
  scope: string[];
  plan: string;
  topic: string;
  planContent?: string;
}
export interface WorkItemApproval {
  id: string;
  status: 'pending' | 'approved' | 'rejected';
  requestedAt: string;
  decidedAt?: string;
  decidedBy?: string;
  reason?: string;
  origin?:
    | { channel: 'website' }
    | {
        channel: 'telegram';
        userId: string;
        chatId: number;
        messageId: number;
        callbackId: string;
      };
}
export const itemScopes = ['system', 'module'] as const;
export type ItemScope = (typeof itemScopes)[number];
export const reviewVerdicts = ['current', 'duplicate-candidate', 'stale', 'needs-repro'] as const;
export type ReviewVerdict = (typeof reviewVerdicts)[number];
export interface WorkItemReviewBasis {
  symptom: string;
  origin: string;
  fix: string;
}
export interface WorkItemReview {
  verdict: ReviewVerdict;
  summary: string;
  evidence: string[];
  duplicateOf?: string;
  basis?: WorkItemReviewBasis;
  revision: string | null;
  reviewedAt: string;
  reviewer: { agent: string; session: string };
}
export interface WorkItemClassification {
  moduleKey?: string | null;
  scope?: ItemScope | null;
  review?:
    | (Pick<WorkItemReview, 'verdict' | 'summary' | 'evidence' | 'duplicateOf' | 'basis'> & {
        revision?: string | null;
        reviewer: WorkItemReview['reviewer'];
      })
    | null;
}
export interface WorkItem {
  id: string;
  title: string;
  kind: ItemKind;
  status: ItemStatus;
  module: string;
  purpose: string;
  impact: string;
  description: string;
  acceptance: AcceptanceCondition[];
  dependencies: string[];
  sources: string[];
  authorizedBy: string | null;
  approval?: WorkItemApproval;
  priority: number;
  reason: string | null;
  createdAt: string;
  updatedAt: string;
  testPaths: string[];
  revision: string | null;
  integratedRevision: string | null;
  integrationVerification?: { reviewedRevision: string; tree: string; match?: 'patch'; integratedTree?: string };
  proposalRetained?: { path: string; referencedBy: string[]; handoffTo?: string };
  revisionRewrites?: RevisionRewrite[];
  design?: WorkItemDesign;
  verificationRevision?: string | null;
  verificationEpoch?: number;
  pause?: WorkItemPause;
  deferral?: { reason: string; at: string; revisitAt?: string };
  withdrawal?: { kind: WithdrawalKind; reason: string; at: string };
  absorbedInto?: string;
  deduplicationKey?: string;
  parent?: string;
  mainline?: string;
  rank?: number;
  rankAuthorizedBy?: string;
  moduleKey?: string;
  scope?: ItemScope;
  review?: WorkItemReview;
}
export interface WorkItemListEntry extends Pick<
  WorkItem,
  'id' | 'title' | 'kind' | 'status' | 'module' | 'impact' | 'priority' | 'createdAt' | 'updatedAt'
> {
  pause?: { kind: PauseKind };
  parent?: string;
  mainline?: string;
  rank?: number;
  moduleKey?: string;
  purpose?: string;
  stage: PlannedStage;
  flags?: StageFlag[];
  sentBack?: number;
  absorbedInto?: string;
  dependencies?: string[];
}
export interface RevisionRewrite {
  from: string;
  to: string;
  fields: Array<'revision' | 'verificationRevision'>;
  tree: string;
  source: 'mapping-file' | 'auto-pair';
  mappingDigest: string;
  approvedBy: string;
  reason: string;
  at: string;
}
export interface ExecutionReport {
  summary: string;
  changes: string[];
  evidence: string[];
  remaining: string[];
  followUps?: string[];
  revision: string | null;
  usage: { inputTokens: number | null; cachedTokens: number | null; outputTokens: number | null };
  verdict?: 'pass' | 'fail';
  acceptanceEvidence?: string[];
  conditions?: Array<{ id: string; met: boolean; evidence: string; carried?: boolean }>;
  partial?: boolean;
}
export interface WorkExecution {
  itemSnapshot?: WorkItem;
  itemAt?: { seq: number; verificationEpoch: number };
  id: string;
  itemId: string;
  role: 'implementation' | 'verification';
  agent: string;
  session: string;
  topic: string;
  worktree: string;
  machine?: string;
  desk?: string;
  status: 'running' | 'completed' | 'blocked' | 'expired';
  startedAt: string;
  deadline: string;
  expiredAt?: string;
  late?: boolean;
  extensions?: ExecutionExtension[];
  retraction?: { reason: string; by: string; at: string };
  finishedAt: string | null;
  report: ExecutionReport | null;
  archive: { status: 'pending' | 'synced'; reference: string | null; error: string | null; failure?: ProductFailure };
  corrections?: ExecutionCorrection[];
}
export interface ExecutionExtension {
  from: string;
  to: string;
  reason: string;
  at: string;
}
export interface ExecutionCorrection {
  field: 'agent' | 'session';
  from: string;
  to: string;
  reason: string;
  correctedBy: string;
  at: string;
}
export interface IssuedSession {
  id: string;
  tool: string;
  cwd: string;
  branch: string;
  issuedAt: string;
}
export interface WorkItemDetail {
  item: WorkItem;
  executions: WorkExecution[];
  stage?: BoardStage;
  history?: Array<{
    at: string;
    from: ItemStatus | null;
    to: ItemStatus;
    reason: string | null;
    changed?: string[] | null;
  }>;
}
export type NewWorkItem = Pick<WorkItem, 'title' | 'kind' | 'module' | 'purpose' | 'impact' | 'description'> & {
  acceptance: ConditionInput[];
} & Partial<
    Pick<WorkItem, 'id' | 'sources' | 'dependencies' | 'priority' | 'testPaths' | 'deduplicationKey' | 'rank'>
  > & {
    parent?: string | null;
    mainline?: string | null;
    authorizedBy?: string;
  };
export type MainlineProgress = 'closed' | 'withdrawn' | 'empty' | 'completed' | 'in-progress' | 'paused' | 'pending';
export interface MainlineMember {
  id: string;
  title: string;
  kind: ItemKind;
  status: ItemStatus;
  priority: number;
  dependencies: string[];
  next: WorkExecution['role'] | null;
  verdict: ReviewVerdict | null;
}
export interface MainlineEntry {
  id: string;
  title: string;
  rank: number | null;
  status: ItemStatus;
  progress: MainlineProgress;
  authorizedBy: string | null;
  rankAuthorizedBy: string | null;
  counts: Partial<Record<ItemStatus, number>>;
  confirmation: { production: number; user: number; notDue: number };
  paused: number;
  members: MainlineMember[];
  next: MainlineMember | null;
}
export interface MainlineView {
  mainlines: MainlineEntry[];
  unassignedOpen: number;
}
