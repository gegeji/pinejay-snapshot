import type { ChronicleCheckView } from '../../../src/shared/contracts/shared/chronicle-wire';
import { isQueryTable, useChronicleQuery, type QueryTable } from './useChronicleQuery';

type Row = Record<string, unknown>;

const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));
const num = (v: unknown): number => (typeof v === 'number' ? v : Number(v) || 0);

function parseJson<T>(raw: unknown, fallback: T, valid: (v: unknown) => boolean): T {
  if (raw && typeof raw === 'object') return valid(raw) ? (raw as T) : fallback;
  if (typeof raw !== 'string' || raw === '') return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    return valid(parsed) ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}
const isObject = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);

const tableRows = (payload: unknown): Row[] => (isQueryTable(payload) ? (payload as QueryTable).rows : []);

export interface ReadState<T> {
  data: T;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
}

export interface CheckIssueRef {
  id: number;
  label: string;
  sub: string | null;
  type: string | null;
}

export interface CheckIssue {
  id: number;
  requestType: string;
  status: string;
  question: string;
  context: string | null;
  fragmentIds: number[];
  entities: CheckIssueRef[];
  events: CheckIssueRef[];
  targets: Array<{ type: 'entity' | 'occurrence' | 'day' | 'none'; id?: number; date?: string; note?: string }>;
  createdAt: string;
  statusChangedAt: string | null;
  resolutionNote: string | null;
  revision: string;
  adjudication: string;
  suggestion: {
    explanation: string;
    changes: Array<{
      table: 'entities' | 'events';
      id: number;
      field: string;
      before: string | null;
      after: string | null;
      label: string;
    }>;
  } | null;
  currentValues: Array<string | null>;
  answer: { text: string; status: string; error?: string } | null;
  finding: CheckIssueFinding | null;
  askedCount: number;
  lastAskedAt: string | null;
  nextAskAfter: string | null;
  answerRevision: string | null;
  answers: CheckAnswerRecord[];
  view: ChronicleCheckView | null;
}

export interface CheckAnswerRecord {
  id: number;
  choice: string;
  input: Record<string, unknown> | null;
  plan: Record<string, unknown> | null;
  state: 'drafting' | 'draft_failed' | 'preview' | 'applied' | 'undone' | string;
  error: string | null;
  result: Record<string, unknown> | null;
  createdAt: string;
  appliedAt: string | null;
  undoneAt: string | null;
}

function parseView(raw: unknown): ChronicleCheckView | null {
  const o = parseJson<Row | null>(raw, null, isObject);
  if (!o || !Array.isArray(o.blocks) || (o.source !== 'generated' && o.source !== 'template')) return null;
  return o as unknown as ChronicleCheckView;
}

export interface CheckIssueJudgment {
  role: 'first' | 'review';
  model: string | null;
  verdict: string | null;
  reason: string | null;
}

export interface CheckIssueFinding {
  statement: { id: number; content: string; excerpt: string } | null;
  judgments: CheckIssueJudgment[];
}

const JUDGMENT_ROLES = ['first', 'review'] as const;

function parseFinding(raw: unknown): CheckIssueFinding | null {
  const o = parseJson<Row | null>(raw, null, isObject);
  if (!o) return null;
  const st = isObject(o.statement) ? (o.statement as Row) : null;
  const judgments = (Array.isArray(o.judgments) ? o.judgments : [])
    .filter(isObject)
    .map((v) => v as Row)
    .filter((j) => (JUDGMENT_ROLES as readonly unknown[]).includes(j.role))
    .map((j) => ({
      role: j.role as CheckIssueJudgment['role'],
      model: strOrNull(j.model),
      verdict: strOrNull(j.verdict),
      reason: strOrNull(j.reason),
    }));
  return {
    statement: st && num(st.id) > 0 ? { id: num(st.id), content: str(st.content), excerpt: str(st.excerpt) } : null,
    judgments,
  };
}

function parseRefs(raw: unknown): CheckIssueRef[] {
  return parseJson<unknown[]>(raw, [], Array.isArray)
    .filter(isObject)
    .map((v) => {
      const o = v as Row;
      return { id: num(o.id), label: str(o.label), sub: strOrNull(o.sub), type: strOrNull(o.type) };
    });
}

export function parseIssue(r: Row | undefined): CheckIssue | null {
  if (!r) return null;
  return {
    id: num(r.id),
    requestType: str(r.request_type),
    status: str(r.status),
    question: str(r.question),
    context: strOrNull(r.context),
    fragmentIds: parseJson<unknown[]>(r.source_fragment_ids, [], Array.isArray)
      .map((v) => Number(v))
      .filter((v) => Number.isInteger(v) && v > 0),
    entities: parseRefs(r.related_entities),
    events: parseRefs(r.related_events),
    targets: parseJson<CheckIssue['targets']>(r.related_targets, [], Array.isArray),
    createdAt: str(r.created_at),
    statusChangedAt: strOrNull(r.status_changed_at),
    resolutionNote: strOrNull(r.resolution_note),
    revision: str(r.revision),
    adjudication: str(r.adjudication),
    suggestion: parseJson(r.suggestion, null, isObject) as CheckIssue['suggestion'],
    currentValues: parseJson(r.current_values, [], Array.isArray) as Array<string | null>,
    answer: parseJson(r.answer, null, isObject) as CheckIssue['answer'],
    finding: parseFinding(r.finding),
    askedCount: num(r.asked_count),
    lastAskedAt: strOrNull(r.last_asked_at),
    nextAskAfter: strOrNull(r.next_ask_after),
    answerRevision: strOrNull(r.answer_revision),
    answers: parseJson<CheckAnswerRecord[]>(r.answers, [], Array.isArray),
    view: parseView(r.check_view),
  };
}

export function useCheckIssue(requestId: number | null): ReadState<CheckIssue | null> {
  const q = useChronicleQuery(requestId ? `/api/chronicle/checks/issues/${requestId}` : null, { identityBound: true });
  return { ...q, data: parseIssue(tableRows(q.payload)[0]) };
}
