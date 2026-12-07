export type FacetKind = 'text' | 'longtext' | 'date' | 'number' | 'enum';

export interface OverviewFacet {
  key: string;
  label: string;
  kind: FacetKind;
  value: string | null;
  empty: boolean;
}

export interface OverviewBadge {
  label: string;
  tone?: string;
}

export interface OverviewExtra {
  key: string;
  value: string;
}

export interface OverviewTimestamp {
  label: string;
  value: string;
}

export interface OverviewCard {
  kind: 'entity' | 'event' | 'fragment';
  title: string;
  subtitle?: string;
  typeLabel?: string;
  summary?: string;
  aliases?: string[];
  badges: OverviewBadge[];
  facets: OverviewFacet[];
  extras: OverviewExtra[];
  timestamps: OverviewTimestamp[];
}

export interface QueryTable {
  columns: string[];
  rows: Array<Record<string, unknown>>;
}

export interface QuerySection {
  heading: string;
  table: QueryTable;
}

export interface MultiSectionResult {
  overview?: OverviewCard;
  sections: QuerySection[];
}

export interface ChronicleClarificationTarget {
  type: string;
  id: number | null;
  date: string | null;
  note: string | null;
}

export interface ChronicleClarificationRequest {
  id: number;
  requestType: string;
  riskLevel: string | null;
  status: string;
  question: string;
  context: string | null;
  sourceFragmentIds: number[];
  relatedEntityIds: number[];
  relatedEventIds: number[];
  relatedTargets: ChronicleClarificationTarget[];
  relatedEntities: Array<{ id: number; name: string | null; canonicalName: string | null; type: string | null }>;
  relatedEvents: Array<{ id: number; title: string | null; date: string | null }>;
  createdAt: string;
  lastAskedAt: string | null;
  nextAskAfter: string | null;
  askedCount: number;
  resolvedAt: string | null;
  resolutionFragmentId: number | null;
  resolutionNote: string | null;
  createdBy: string | null;
  statusActor: string | null;
  statusChangedAt: string | null;
  statusReason: string | null;
  auditorRunId: number | null;
}

export const CHRONICLE_CLARIFICATION_SEGMENTS = ['decide', 'checking', 'handled'] as const;
export type ChronicleClarificationSegment = (typeof CHRONICLE_CLARIFICATION_SEGMENTS)[number];

export const CHRONICLE_CLARIFICATION_CATEGORIES = [
  'who',
  'group',
  'same_person',
  'wrong_holder',
  'unsupported',
  'date',
  'contradiction',
  'relation',
  'other',
] as const;
export type ChronicleClarificationCategory = (typeof CHRONICLE_CLARIFICATION_CATEGORIES)[number];

export type ChronicleClarificationTitle =
  { kind: 'text'; text: string } | { kind: 'pair'; names: [string, string] } | { kind: 'question'; text: string };

export type ChronicleClarificationLean =
  | { kind: 'answered'; text: string }
  | { kind: 'models-agree'; verdict: string }
  | { kind: 'models-disagree'; first: string; review: string }
  | { kind: 'view'; text: string };

export interface ChronicleClarificationListRow {
  id: number;
  requestType: string;
  status: string;
  category: ChronicleClarificationCategory;
  title: ChronicleClarificationTitle;
  lean: ChronicleClarificationLean | null;
  customLabel?: string | null;
  createdAt: string | null;
  askedCount: number;
}

export type ChronicleClarificationList = {
  view: 'clarification-list';
  segment: ChronicleClarificationSegment;
  now: string;
  counts: Record<ChronicleClarificationSegment, number>;
  q?: string | null;
  groups: Array<{
    category: ChronicleClarificationCategory;
    label?: string | null;
    total: number;
    offset: number;
    rows: ChronicleClarificationListRow[];
    customLabels?: Array<{ label: string; total: number }>;
  }>;
};

export interface ChronicleClarificationPage {
  limit: number;
  offset: number;
  total: number;
  hasMore: boolean;
}

export const CHRONICLE_CHECK_PLAN_LINE_KINDS = [
  'confirm',
  'retract',
  'add',
  'rewrite',
  'rank',
  'create',
  'join',
  'leave',
  'merge',
  'different',
  'alias',
  'occurrence',
  'close',
] as const;
export type ChronicleCheckPlanLineKind = (typeof CHRONICLE_CHECK_PLAN_LINE_KINDS)[number];

export interface ChronicleCheckPlanLine {
  kind: ChronicleCheckPlanLineKind;
  text: string;
  to?: string | null;
  step: number;
}

export type ChronicleCheckPlanStep = { op: string } & Record<string, unknown>;

export const CHRONICLE_CHECK_VIEW_BLOCK_KINDS = [
  'question',
  'choice',
  'per-statement',
  'entity-picker',
  'quote',
  'followup',
  'change-list',
  'side-finding',
] as const;
export type ChronicleCheckViewBlockKind = (typeof CHRONICLE_CHECK_VIEW_BLOCK_KINDS)[number];

export const CHRONICLE_CHECK_VIEW_ENTITY_TYPES = ['person', 'group', 'place', 'organization', 'occurrence'] as const;
export type ChronicleCheckViewEntityType = (typeof CHRONICLE_CHECK_VIEW_ENTITY_TYPES)[number];

export const CHRONICLE_CHECK_VIEW_STATUSES = ['queued', 'ready', 'failed', 'stale'] as const;
export type ChronicleCheckViewStatus = (typeof CHRONICLE_CHECK_VIEW_STATUSES)[number];

export interface ChronicleCheckViewEvidence {
  fragmentId: number;
  quote: string;
  statementId?: number;
}

export interface ChronicleCheckViewEntity {
  id: number;
  name: string;
  type: ChronicleCheckViewEntityType;
}

export interface ChronicleCheckViewNewEntity {
  key: string;
  name: string;
  type: ChronicleCheckViewEntityType;
}

export interface ChronicleCheckViewOption {
  id: string;
  label: string;
  consequence: string;
  basis: { text: string; evidence: ChronicleCheckViewEvidence[] } | null;
  steps: ChronicleCheckPlanStep[] | null;
  opens: string | null;
  copy?: string;
  params?: Record<string, string>;
  draft?: string | null;
  merge?: ChronicleCheckMergeTable | null;
  answer?: string | null;
  confirmable: boolean;
  error: string | null;
}

export interface ChronicleCheckMergeTable {
  keep: number;
  entities: Array<{ id: number; name: string; statements: number }>;
  facts: Array<{ attribute: string; label: string; values: [string[], string[]]; conflict: boolean }>;
}

export type ChronicleCheckRowPick = number | `new${number}` | 'unknown' | 'retract';

export type ChronicleCheckViewBlock =
  | { kind: 'question'; text: string; objectTitle: string; copy?: string }
  | { kind: 'choice'; id: string; multiple: boolean; recommended: string | null; options: ChronicleCheckViewOption[] }
  | {
      kind: 'per-statement';
      id: string;
      role: 'subject' | 'holder' | 'object' | 'any';
      rows: Array<{
        statementId: number;
        content: string;
        current: ChronicleCheckViewEntity | null;
        candidates: Array<ChronicleCheckViewEntity | ChronicleCheckViewNewEntity>;
        suggested: number | string | null;
        allow?: Array<'unknown' | 'retract'>;
      }>;
      retract?: number[];
    }
  | {
      kind: 'entity-picker';
      id: string;
      multiple: boolean;
      types: ChronicleCheckViewEntityType[];
      allowCreate: boolean;
      recommended: Array<{ entity: ChronicleCheckViewEntity; reason: string; evidence: ChronicleCheckViewEvidence[] }>;
      target?: { statements: number[]; role: 'subject' | 'holder' | 'object' } | null;
    }
  | { kind: 'quote'; fragmentId: number; excerpt: string; highlights: string[] }
  | { kind: 'followup'; id: string; question: string; why: string | null; answers: string[]; copy?: string }
  | { kind: 'change-list'; option: string; lines: ChronicleCheckPlanLine[] }
  | {
      kind: 'side-finding';
      title: string;
      detail: string;
      entities: Array<ChronicleCheckViewEntity & { statements?: number }>;
      statements: number[];
      settled?: { action: 'open' | 'ignore'; requestId: number | null; at: string } | null;
    };

export const CHRONICLE_CHECK_VIEW_SOURCES = ['generated', 'template'] as const;
export type ChronicleCheckViewSource = (typeof CHRONICLE_CHECK_VIEW_SOURCES)[number];

export interface ChronicleCheckView {
  requestId: number;
  source: ChronicleCheckViewSource;
  fallback: ChronicleCheckViewStatus | 'none' | null;
  status: ChronicleCheckViewStatus;
  category: ChronicleClarificationCategory | null;
  customLabel: string | null;
  customReason: string | null;
  objectTitle: string | null;
  tendency: string | null;
  blocks: ChronicleCheckViewBlock[];
  dropped: Array<{ what: string; why: string }>;
  error: string | null;
  model: string | null;
  generatedAt: string | null;
  basis: string | null;
}
