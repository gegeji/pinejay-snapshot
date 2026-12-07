import { isMultiSection } from './useChronicleQuery';
import { apiFetch } from '../lib/apiFetch';
import { assertApiSuccess, ApiError } from '../lib/apiError';
import { useEffect, useRef, useState } from 'react';

export type FindingGroup = 'all' | 'fixed' | 'with_user' | 'system' | 'upheld' | 'shelved' | 'stale' | 'reverted';
export const FINDING_GROUPS: readonly FindingGroup[] = [
  'all',
  'with_user',
  'system',
  'fixed',
  'upheld',
  'shelved',
  'stale',
  'reverted',
];

export interface ProposalLine {
  kind: string;
  text: string;
  to?: string;
}

export interface CaseDetail {
  statements: number[];
  entities: number[];
  proposal: { verdict: string | null; reason: string | null; lines: ProposalLine[] } | null;
  review: { agree: boolean; reason: string | null } | null;
}

export interface BoardFinding {
  recordId: number | null;
  kind: string | null;
  statementId: string | null;
  fragmentId: number | null;
  verdict: string | null;
  checkedAt: string | null;
  caseId: number | null;
  caseState: string | null;
  group: FindingGroup | null;
  stateReason: string | null;
  step: string | null;
  firstModel: string | null;
  reviewModel: string | null;
  detail: CaseDetail | null;
  requestId: number | null;
  requestStatus: string | null;
  question: string | null;
  source: { date: string | null; excerpt: string | null; content: string | null } | null;
  note?: string | null;
  reviewVerdict?: string | null;
  fixedAt?: string | null;
  revertedAt?: string | null;
  requestType?: string | null;
  context?: string | null;
  requestCreatedAt?: string | null;
  lastAskedAt?: string | null;
  askedCount?: number | null;
  inline?: InlineAnswers | null;
}

export interface InlineAnswers {
  source: 'generated' | 'template';
  revision: string;
  yes: string;
  no: string;
  unsure: string | null;
  question: string | null;
}

export interface FindingBoard {
  findings: BoardFinding[];
  remaining: number;
  previousRecordId?: number | null;
  counts: Record<FindingGroup, number>;
  waiting: BoardFinding[];
}

type Row = Record<string, unknown>;

const text = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));
const whole = (v: unknown): number | null => {
  const n = Number(v);
  return v !== null && v !== undefined && v !== '' && Number.isSafeInteger(n) ? n : null;
};

const optionId = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9]{1,8}$/.test(v);

function parseInline(raw: unknown): InlineAnswers | null {
  if (typeof raw !== 'string') return null;
  try {
    const o = JSON.parse(raw) as Row;
    if (o.source !== 'generated' && o.source !== 'template') return null;
    if (typeof o.revision !== 'string' || !/^[0-9a-f]{64}$/.test(o.revision)) return null;
    if (!optionId(o.yes) || !optionId(o.no) || !(o.unsure === null || optionId(o.unsure))) return null;
    const question = typeof o.question === 'string' && o.question.trim() ? o.question : null;
    return { source: o.source, revision: o.revision, yes: o.yes, no: o.no, unsure: o.unsure, question };
  } catch {
    return null;
  }
}

function parseObject(raw: unknown): Row | null {
  if (typeof raw !== 'string') return null;
  try {
    const o: unknown = JSON.parse(raw);
    return o && typeof o === 'object' && !Array.isArray(o) ? (o as Row) : null;
  } catch {
    return null;
  }
}

function parseSource(raw: unknown): BoardFinding['source'] {
  const o = parseObject(raw);
  return o ? { date: text(o.date), excerpt: text(o.excerpt), content: text(o.content) } : null;
}

const idList = (v: unknown): number[] =>
  Array.isArray(v) ? v.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0) : [];

function parseLine(v: unknown): ProposalLine | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Row;
  if (typeof o.kind !== 'string' || typeof o.text !== 'string') return null;
  return typeof o.to === 'string' ? { kind: o.kind, text: o.text, to: o.to } : { kind: o.kind, text: o.text };
}

export function parseCaseDetail(raw: unknown): CaseDetail | null {
  const o = parseObject(raw);
  if (!o) return null;
  const p = o.proposal && typeof o.proposal === 'object' ? (o.proposal as Row) : null;
  const r = o.review && typeof o.review === 'object' ? (o.review as Row) : null;
  return {
    statements: idList(o.statements),
    entities: idList(o.entities),
    proposal: p
      ? {
          verdict: text(p.verdict),
          reason: text(p.reason),
          lines: (Array.isArray(p.lines) ? p.lines : []).map(parseLine).filter((l): l is ProposalLine => l !== null),
        }
      : null,
    review: r ? { agree: r.agree === true, reason: text(r.reason) } : null,
  };
}

const groupOf = (v: unknown): FindingGroup | null =>
  typeof v === 'string' && v !== 'all' && (FINDING_GROUPS as readonly string[]).includes(v)
    ? (v as FindingGroup)
    : null;

export function parseBoardFinding(r: Row): BoardFinding {
  return {
    recordId: whole(r.record_id),
    kind: text(r.check_kind),
    statementId: text(r.target_id),
    fragmentId: whole(r.fragment_id),
    verdict: text(r.verdict),
    checkedAt: text(r.checked_at),
    caseId: whole(r.case_id),
    caseState: text(r.case_state),
    group: groupOf(r.board_group),
    stateReason: text(r.state_reason),
    step: text(r.step),
    firstModel: text(r.first_model),
    reviewModel: text(r.review_model),
    detail: parseCaseDetail(r.case_detail),
    requestId: whole(r.request_id),
    requestStatus: text(r.request_status),
    question: text(r.question),
    source: parseSource(r.source_check),
    note: text(r.note),
    reviewVerdict: text(r.review_verdict),
    fixedAt: text(r.fixed_at),
    revertedAt: text(r.reverted_at),
    requestType: text(r.request_type),
    context: text(r.context),
    requestCreatedAt: text(r.request_created_at),
    lastAskedAt: text(r.last_asked_at),
    askedCount: whole(r.asked_count),
    inline: parseInline(r.inline_answer),
  };
}

const sectionRows = (payload: unknown, heading: string): Row[] =>
  isMultiSection(payload) ? ((payload.sections.find((s) => s.heading === heading)?.table.rows ?? []) as Row[]) : [];

export interface FindingBoardQuery {
  group: FindingGroup;
  firstPage: number;
  pageSize: number;
  extraPages: number;
  entityId: number | null;
  waitingLimit?: number;
}

const EMPTY_COUNTS = Object.fromEntries(FINDING_GROUPS.map((g) => [g, 0])) as Record<FindingGroup, number>;

async function readFindingPage(path: string, signal: AbortSignal): Promise<FindingBoard> {
  const res = await apiFetch(path, { signal });
  const body: { ok: boolean; payload?: unknown } = await res.json();
  assertApiSuccess(res, body);
  const payload: unknown = body.payload;
  const counts = { ...EMPTY_COUNTS };
  for (const r of sectionRows(payload, 'Counts')) {
    const group = String(r.state) as FindingGroup;
    if (group in counts) counts[group] = Number(r.n) || 0;
  }
  const page = sectionRows(payload, 'Findings page')[0];
  const rows = sectionRows(payload, 'Findings').map(parseBoardFinding);
  return {
    findings: rows,
    previousRecordId: page && 'previous_record_id' in page ? whole(page.previous_record_id) : undefined,
    remaining: rows.length ? Math.max(0, (whole(page?.total) ?? 0) - (whole(page?.offset) ?? 0) - rows.length) : 0,
    counts,
    waiting: sectionRows(payload, 'Waiting').map(parseBoardFinding),
  };
}

export function useFindingBoard(q: FindingBoardQuery) {
  const { group, entityId, firstPage, pageSize, waitingLimit, extraPages } = q;
  const [revision, setRevision] = useState(0);
  const key = JSON.stringify([group, entityId, firstPage, pageSize, waitingLimit]);
  const [result, setResult] = useState<{
    key: string;
    pages: FindingBoard[];
    error?: string;
  } | null>(null);
  const cache = useRef<{ key: string; revision: number; pages: FindingBoard[] } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const prior = cache.current;
    const pages = prior?.key === key && prior.revision === revision ? prior.pages.slice(0, extraPages + 1) : [];
    const requests = [];
    for (let page = pages.length; page <= extraPages; page++) {
      const offset = page === 0 ? 0 : firstPage + (page - 1) * pageSize;
      const qs = new URLSearchParams({
        state: group,
        limit: String(page === 0 ? firstPage : pageSize),
        offset: String(offset),
      });
      if (entityId !== null) qs.set('entity_id', String(entityId));
      if (waitingLimit !== undefined) qs.set('waiting_limit', String(page === 0 ? waitingLimit : 0));
      requests.push(readFindingPage(`/api/chronicle/checks/finding-board?${qs}`, controller.signal));
    }
    Promise.all(requests)
      .then((loaded) => {
        if (controller.signal.aborted) return;
        const boundary = loaded[0]?.previousRecordId;
        if (pages.length && boundary !== undefined && boundary !== (pages.at(-1)?.findings.at(-1)?.recordId ?? null)) {
          setRevision((value) => value + 1);
          return;
        }
        const next = [...pages, ...loaded];
        cache.current = { key, revision, pages: next };
        setResult({ key, pages: next });
      })
      .catch((err: Error) => {
        if (controller.signal.aborted) return;
        setResult((last) => ({
          key,
          pages: last?.key === key ? last.pages : [],
          error: err instanceof ApiError ? (err.legacyText ?? err.message) : err.message,
        }));
      });
    return () => controller.abort();
  }, [key, group, entityId, firstPage, pageSize, waitingLimit, extraPages, revision]);

  const current = result?.key === key ? result : null;
  const last = current?.pages.at(-1);
  const findings = new Map<number | null, BoardFinding>();
  for (const page of current?.pages ?? []) {
    for (const finding of page.findings) findings.set(finding.recordId, finding);
  }
  return {
    data: {
      findings: [...findings.values()],
      remaining: last?.remaining ?? 0,
      counts: last?.counts ?? EMPTY_COUNTS,
      waiting: current?.pages[0]?.waiting ?? [],
    },
    error: current?.error,
    settled: Boolean(current?.error || current?.pages.length === extraPages + 1),
    refresh: () => setRevision((value) => value + 1),
  };
}
