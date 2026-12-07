import type { Database } from 'better-sqlite3';
import { createHash } from 'node:crypto';

import type {
  ChronicleCheckPlanLine,
  ChronicleCheckPlanStep,
  ChronicleCheckView,
  ChronicleCheckViewBlock,
  ChronicleCheckViewEntity,
  ChronicleCheckViewEntityType,
  ChronicleCheckViewEvidence,
  ChronicleCheckViewNewEntity,
  ChronicleCheckViewOption,
  ChronicleCheckViewStatus,
  ChronicleClarificationCategory,
} from '../../../shared/contracts/shared/chronicle-wire.js';
import {
  CHRONICLE_CHECK_VIEW_BLOCK_KINDS,
  CHRONICLE_CHECK_VIEW_ENTITY_TYPES,
  CHRONICLE_CLARIFICATION_CATEGORIES,
} from '../../../shared/contracts/shared/chronicle-wire.js';
import { DRY_RUN, planRun, requestRow, type RequestRow } from './check-answers.js';
import { dbVersionMarker } from './row-decode.js';
import { CREATABLE_TYPES, parsePlanSteps, planBasis, tryPlan, type PlanStep } from './check-plan.js';
import { writeAudit } from './audit.js';
import { getWritableDb } from './connection.js';
import { ChronicleInvalidInputError, nowIso, requirePositiveInteger } from './helpers.js';
import { addClarificationRequest } from './writes-topics.js';
import { CHECK_ASSISTANT_MODEL } from './access-policy.js';

export const CHECK_VIEWS_SQL = `
CREATE TABLE IF NOT EXISTS check_request_views (
  request_id INTEGER PRIMARY KEY,
  status TEXT NOT NULL,
  basis TEXT,
  refs TEXT,
  category TEXT,
  custom_label TEXT,
  custom_reason TEXT,
  object_title TEXT,
  tendency TEXT,
  blocks TEXT,
  dropped TEXT,
  error TEXT,
  model TEXT,
  generated_at TEXT,
  run_session_id TEXT,
  run_task_id TEXT,
  run_basis TEXT,
  run_started_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_check_request_views_run ON check_request_views(run_session_id);
CREATE TABLE IF NOT EXISTS check_categories (
  label TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  category TEXT,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS check_assistant_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  turns TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  UNIQUE (request_id, session_id)
);
CREATE TABLE IF NOT EXISTS check_assistant_said (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  text TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_check_assistant_said_session ON check_assistant_said(session_id);
CREATE TABLE IF NOT EXISTS check_side_findings (
  request_id INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  action TEXT NOT NULL,
  opened_request_id INTEGER,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  PRIMARY KEY (request_id, idx)
);
`;

export function applyCheckViewSchema(db: Database): void {
  db.exec(CHECK_VIEWS_SQL);
}

const OPEN = ['open', 'asked'];
const MAX_BLOCKS = 12;
const MAX_OPTIONS = 6;
const MAX_ROWS = 60;
const MAX_RECOMMENDED = 8;
const BLOCK_ID = /^[a-z0-9_-]{1,40}$/;
const OPTION_ID = /^[a-z0-9]{1,8}$/;
const NEW_KEY = /^new[0-9]$/;
const OPENABLE: ReadonlySet<string> = new Set(['per-statement', 'entity-picker', 'followup']);

interface ViewRow {
  request_id: number;
  status: ChronicleCheckViewStatus;
  basis: string | null;
  refs: string | null;
  category: string | null;
  custom_label: string | null;
  custom_reason: string | null;
  object_title: string | null;
  tendency: string | null;
  blocks: string | null;
  dropped: string | null;
  error: string | null;
  model: string | null;
  generated_at: string | null;
  run_session_id: string | null;
  run_task_id: string | null;
  run_basis: string | null;
  run_started_at: string | null;
}

function parse<T>(raw: string | null | undefined): T | null {
  try {
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

const isId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const toId = (v: unknown): number | null => {
  const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : v;
  return isId(n) ? n : null;
};
const text = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.trim() !== '' && v.trim().length <= max ? v.trim() : null;
const squash = (s: string) => s.replace(/\s+/g, '');
const record = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

export function viewRow(db: Database, requestId: number): ViewRow | null {
  return (
    (db.prepare('SELECT * FROM check_request_views WHERE request_id = ?').get(requestId) as ViewRow | undefined) ?? null
  );
}

function entityRows(db: Database, ids: Iterable<number>) {
  const sorted = [...new Set(ids)].sort((a, b) => a - b);
  if (sorted.length === 0) return [];
  const rows = db
    .prepare(
      `SELECT id, type, display_name, merged_into FROM entities
        WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`,
    )
    .all(JSON.stringify(sorted)) as Array<{
    id: number;
    type: string;
    display_name: string;
    merged_into: number | null;
  }>;
  const byId = new Map(rows.map((r) => [r.id, r]));
  return sorted.map((id) => byId.get(id) ?? { id });
}

export function viewBasis(
  db: Database,
  row: RequestRow,
  refs: Iterable<number>,
  plans: ReadonlyArray<readonly PlanStep[]>,
): string {
  const scope = planRun(db, row, '', 'host', null).scope;
  const sortedIds = [...scope.statements].sort((a, b) => a - b);
  const stmtById = new Map<number, unknown>();
  if (sortedIds.length > 0) {
    const found = db
      .prepare(`SELECT * FROM statements WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`)
      .all(JSON.stringify(sortedIds)) as Array<{ id: number }>;
    for (const s of found) stmtById.set(s.id, s);
  }
  const statements = sortedIds.map((sid) => stmtById.get(sid) ?? null);
  const request = [row.id, row.request_type, row.status, row.context, row.source_fragment_ids, row.related_entity_ids];
  const parts = [request, statements, entityRows(db, refs), plans.map((steps) => planBasis(db, [...steps], null))];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function storedPlans(blocks: ChronicleCheckViewBlock[]): PlanStep[][] {
  const out: PlanStep[][] = [];
  for (const b of blocks)
    if (b.kind === 'choice') for (const o of b.options) if (o.steps) out.push(parsePlanSteps(o.steps));
  return out;
}

export function currentViewBasis(db: Database, row: RequestRow, view: ViewRow): string {
  const refs = parse<number[]>(view.refs) ?? [];
  return viewBasis(db, row, refs, storedPlans(parse<ChronicleCheckViewBlock[]>(view.blocks) ?? []));
}

const VIEW_STATUS_CACHE = new WeakMap<Database, { marker: string; map: Map<string, ChronicleCheckViewStatus> }>();

export function checkViewStatus(db: Database, row: RequestRow, view: ViewRow): ChronicleCheckViewStatus {
  if (view.status !== 'ready') return view.status;
  const marker = dbVersionMarker(db);
  let bucket = VIEW_STATUS_CACHE.get(db);
  if (!bucket || bucket.marker !== marker) {
    bucket = { marker, map: new Map() };
    VIEW_STATUS_CACHE.set(db, bucket);
  }
  const key = `${row.id}|${view.basis ?? ''}|${row.status}|${row.request_type}|${row.source_fragment_ids ?? ''}|${row.related_entity_ids ?? ''}|${row.context ?? ''}|${createHash(
    'sha256',
  )
    .update(view.refs + '\u0000' + view.blocks)
    .digest('hex')}`;
  const cached = bucket.map.get(key);
  if (cached !== undefined) return cached;
  const status: ChronicleCheckViewStatus =
    view.basis !== null && view.basis === currentViewBasis(db, row, view) ? 'ready' : 'stale';
  bucket.map.set(key, status);
  return status;
}

function sideFindingsRead(db: Database, requestId: number, blocks: ChronicleCheckViewBlock[]) {
  const settled = db
    .prepare('SELECT idx, action, opened_request_id, at FROM check_side_findings WHERE request_id = ?')
    .all(requestId) as Array<{ idx: number; action: 'open' | 'ignore'; opened_request_id: number | null; at: string }>;
  let i = -1;
  return blocks.map((b): ChronicleCheckViewBlock => {
    if (b.kind !== 'side-finding') return b;
    i += 1;
    const s = settled.find((x) => x.idx === i);
    return {
      ...b,
      entities: b.entities.map((e) => ({
        ...e,
        statements: (
          db
            .prepare(
              'SELECT COUNT(*) AS n FROM statements WHERE retracted_at IS NULL AND ? IN (subject_id, object_id, holder_id)',
            )
            .get(e.id) as { n: number }
        ).n,
      })),
      settled: s ? { action: s.action, requestId: s.opened_request_id, at: s.at } : null,
    };
  });
}

export function checkView(db: Database, requestId: number): ChronicleCheckView | null {
  const view = viewRow(db, requestId);
  if (!view) return null;
  const row = requestRow(db, requestId);
  const status = checkViewStatus(db, row, view);
  const blocks = sideFindingsRead(db, requestId, parse<ChronicleCheckViewBlock[]>(view.blocks) ?? []);
  return {
    requestId,
    source: 'generated',
    fallback: null,
    status,
    category: (view.category as ChronicleClarificationCategory | null) ?? null,
    customLabel: view.custom_label,
    customReason: view.custom_reason,
    objectTitle: view.object_title,
    tendency: view.tendency,
    blocks:
      status === 'stale'
        ? blocks.map((b) =>
            b.kind === 'choice'
              ? {
                  ...b,
                  options: b.options.map((o) => ({ ...o, confirmable: false, error: o.error ?? 'CHECK_VIEW_STALE' })),
                }
              : b,
          )
        : blocks,
    dropped: parse<Array<{ what: string; why: string }>>(view.dropped) ?? [],
    error: view.error,
    model: view.model,
    generatedAt: view.generated_at,
    basis: view.basis,
  };
}

interface Checked {
  dropped: Array<{ what: string; why: string }>;
  refs: Set<number>;
}

function entityRef(
  db: Database,
  v: unknown,
  types: readonly string[],
  c: Checked,
  what: string,
): ChronicleCheckViewEntity | null {
  const id = toId(v);
  if (id === null) {
    c.dropped.push({ what, why: 'not a profile id' });
    return null;
  }
  const e = db.prepare('SELECT id, type, display_name, merged_into FROM entities WHERE id = ?').get(id) as
    { id: number; type: string; display_name: string; merged_into: number | null } | undefined;
  if (!e) c.dropped.push({ what, why: `profile ${id} not found` });
  else if (e.merged_into !== null) c.dropped.push({ what, why: `profile ${id} was merged into ${e.merged_into}` });
  else if (!types.includes(e.type)) c.dropped.push({ what, why: `profile ${id} is a ${e.type}` });
  else {
    c.refs.add(e.id);
    return { id: e.id, name: e.display_name, type: e.type as ChronicleCheckViewEntityType };
  }
  return null;
}

function fragmentText(db: Database, id: number): string | null {
  return (
    (db.prepare('SELECT raw_text FROM fragments WHERE id = ?').get(id) as { raw_text: string } | undefined)?.raw_text ??
    null
  );
}

function evidenceList(db: Database, raw: unknown, c: Checked, what: string): ChronicleCheckViewEvidence[] {
  const out: ChronicleCheckViewEvidence[] = [];
  for (const [i, item] of (Array.isArray(raw) ? raw : []).slice(0, 6).entries()) {
    const e = record(item);
    const fid = toId(e?.fragment_id);
    const quote = text(e?.quote, 400);
    const label = `${what} evidence ${i}`;
    if (fid === null || quote === null) {
      c.dropped.push({ what: label, why: 'needs fragment_id and quote' });
      continue;
    }
    const raw_text = fragmentText(db, fid);
    if (raw_text === null) {
      c.dropped.push({ what: label, why: `fragment ${fid} not found` });
      continue;
    }
    if (!squash(raw_text).includes(squash(quote))) {
      c.dropped.push({ what: label, why: `quote is not in fragment ${fid}` });
      continue;
    }
    const sid = e?.statement_id === undefined ? null : toId(e.statement_id);
    if (sid !== null) {
      const s = db.prepare('SELECT fragment_id FROM statements WHERE id = ? AND retracted_at IS NULL').get(sid) as
        { fragment_id: number } | undefined;
      if (!s || s.fragment_id !== fid) {
        c.dropped.push({ what: label, why: `statement ${sid} is not a live statement of fragment ${fid}` });
        continue;
      }
    }
    out.push({ fragmentId: fid, quote, ...(sid !== null ? { statementId: sid } : {}) });
  }
  return out;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);

function checkOption(
  db: Database,
  row: RequestRow,
  raw: unknown,
  c: Checked,
  optionIds: Set<string>,
  assistant: boolean,
): (ChronicleCheckViewOption & { lines: ChronicleCheckPlanLine[] | null }) | null {
  const o = record(raw);
  const id = typeof o?.id === 'string' ? o.id.trim() : '';
  const what = `option ${id || '?'}`;
  if (!OPTION_ID.test(id) || optionIds.has(id)) {
    c.dropped.push({ what, why: 'option id must be unique, a-z0-9, at most 8 characters' });
    return null;
  }
  const label = text(o?.label, 80);
  const consequence = text(o?.consequence, 300);
  if (!label || !consequence) {
    c.dropped.push({ what, why: 'label and consequence required' });
    return null;
  }
  const opens = typeof o?.opens === 'string' && BLOCK_ID.test(o.opens) ? o.opens : null;
  if (o?.steps === undefined && opens === null) {
    c.dropped.push({ what, why: 'needs steps or opens' });
    return null;
  }
  optionIds.add(id);
  const basisRaw = record(o?.basis);
  const basisText = text(basisRaw?.text, 300);
  const basis = basisText
    ? { text: basisText, evidence: evidenceList(db, basisRaw?.evidence, c, `${what} basis`) }
    : null;
  const answer = assistant ? text(o?.answer, 2000) : null;
  if (o?.answer !== undefined && answer === null)
    c.dropped.push({
      what: `${what} answer`,
      why: 'only the check assistant quotes the user, at most 2000 characters',
    });
  let steps: PlanStep[] | null = null;
  let lines: ChronicleCheckPlanLine[] | null = null;
  let error: string | null = null;
  if (o?.steps !== undefined) {
    try {
      steps = parsePlanSteps(o.steps);
      lines = tryPlan(db, steps, planRun(db, row, answer ?? '', 'host-check-view', DRY_RUN));
    } catch (err) {
      error = errorText(err);
      lines = null;
    }
  } else error = 'CHECK_OPTION_NEEDS_INPUT';
  return {
    id,
    label,
    consequence,
    basis,
    steps: steps ? (steps as unknown as ChronicleCheckPlanStep[]) : null,
    opens,
    ...(answer ? { answer } : {}),
    confirmable: steps !== null && lines !== null,
    error,
    lines,
  };
}

export interface CheckedView {
  category: ChronicleClarificationCategory;
  customLabel: string | null;
  customReason: string | null;
  objectTitle: string;
  tendency: string | null;
  blocks: ChronicleCheckViewBlock[];
  dropped: Array<{ what: string; why: string }>;
  refs: number[];
  plans: PlanStep[][];
}

export function checkProposedView(
  db: Database,
  row: RequestRow,
  raw: Record<string, unknown>,
  { assistant = false }: { assistant?: boolean } = {},
): CheckedView {
  const c: Checked = { dropped: [], refs: new Set() };
  const categoryRaw = typeof raw.category === 'string' ? raw.category : '';
  let category = (CHRONICLE_CLARIFICATION_CATEGORIES as readonly string[]).includes(categoryRaw)
    ? (categoryRaw as ChronicleClarificationCategory)
    : 'other';
  if (category !== categoryRaw)
    c.dropped.push({ what: 'category', why: `unknown category ${categoryRaw || '(none)'}` });
  let customLabel = category === 'other' ? text(raw.custom_label, 20) : null;
  const customReason = customLabel ? text(raw.custom_reason, 200) : null;
  if (customLabel && !customReason) {
    c.dropped.push({ what: 'custom_label', why: 'a custom category needs custom_reason' });
    customLabel = null;
  }
  const mapped = customLabel ? categoryRule(db, customLabel) : null;
  if (mapped?.action === 'merge' && mapped.category) {
    category = mapped.category;
    customLabel = null;
  }
  const objectTitle = text(raw.object_title, 120) ?? row.question.trim().slice(0, 120);
  const tendency = text(typeof raw.tendency === 'string' ? raw.tendency.replace(/\s*\n\s*/g, ' ') : null, 120);

  const blocks: ChronicleCheckViewBlock[] = [];
  const changeLists: ChronicleCheckViewBlock[] = [];
  const plans: PlanStep[][] = [];
  const blockIds = new Set<string>();
  const optionIds = new Set<string>();
  const scope = planRun(db, row, '', 'host-check-view', null).scope;
  let question: ChronicleCheckViewBlock | null = null;
  const rawBlocks = Array.isArray(raw.blocks) ? raw.blocks : [];
  if (rawBlocks.length > MAX_BLOCKS) c.dropped.push({ what: 'blocks', why: `only the first ${MAX_BLOCKS} are kept` });

  for (const [i, item] of rawBlocks.slice(0, MAX_BLOCKS).entries()) {
    const b = record(item);
    const kind = typeof b?.kind === 'string' ? b.kind : '';
    const what = `block ${i} (${kind || '?'})`;
    if (!b || !(CHRONICLE_CHECK_VIEW_BLOCK_KINDS as readonly string[]).includes(kind)) {
      c.dropped.push({ what, why: 'unknown block kind' });
      continue;
    }
    if (kind === 'change-list') {
      c.dropped.push({ what, why: 'change lists come from the Host dry run' });
      continue;
    }
    const id = typeof b.id === 'string' ? b.id.trim() : '';
    const needsId = kind !== 'question' && kind !== 'quote' && kind !== 'side-finding';
    if (needsId && (!BLOCK_ID.test(id) || blockIds.has(id))) {
      c.dropped.push({ what, why: 'block id must be unique, a-z0-9_-' });
      continue;
    }
    switch (kind) {
      case 'question': {
        const q = text(b.text, 300);
        if (!q || question) {
          c.dropped.push({ what, why: question ? 'one question block only' : 'text required' });
          continue;
        }
        question = { kind: 'question', text: q, objectTitle };
        continue;
      }
      case 'choice': {
        const options: ChronicleCheckViewOption[] = [];
        for (const raw of (Array.isArray(b.options) ? b.options : []).slice(0, MAX_OPTIONS)) {
          const o = checkOption(db, row, raw, c, optionIds, assistant);
          if (!o) continue;
          const { lines, ...option } = o;
          options.push(option);
          if (option.steps) plans.push(parsePlanSteps(option.steps));
          if (lines) changeLists.push({ kind: 'change-list', option: option.id, lines });
        }
        if (options.length === 0) {
          c.dropped.push({ what, why: 'no usable option' });
          continue;
        }
        const recommended =
          typeof b.recommended === 'string' && options.some((o) => o.id === b.recommended) ? b.recommended : null;
        blocks.push({ kind: 'choice', id, multiple: b.multiple === true, recommended, options });
        break;
      }
      case 'per-statement': {
        const role = b.role === 'subject' || b.role === 'object' ? b.role : 'holder';
        const rows: Extract<ChronicleCheckViewBlock, { kind: 'per-statement' }>['rows'] = [];
        for (const [j, rr] of (Array.isArray(b.rows) ? b.rows : []).slice(0, MAX_ROWS).entries()) {
          const r = record(rr);
          const sid = toId(r?.statement_id);
          const s =
            sid === null
              ? undefined
              : (db
                  .prepare(
                    'SELECT id, content, subject_id, object_id, holder_id FROM statements WHERE id = ? AND retracted_at IS NULL',
                  )
                  .get(sid) as
                  | {
                      id: number;
                      content: string;
                      subject_id: number;
                      object_id: number | null;
                      holder_id: number | null;
                    }
                  | undefined);
          if (!s || !scope.statements.has(s.id)) {
            c.dropped.push({
              what: `${what} row ${j}`,
              why: `statement ${sid ?? '?'} is not a live statement of this request`,
            });
            continue;
          }
          const currentId = role === 'subject' ? s.subject_id : role === 'object' ? s.object_id : s.holder_id;
          const current =
            currentId === null
              ? null
              : entityRef(db, currentId, CHRONICLE_CHECK_VIEW_ENTITY_TYPES, { dropped: [], refs: c.refs }, '');
          const candidates: Array<ChronicleCheckViewEntity | ChronicleCheckViewNewEntity> = [];
          for (const [k, cc] of (Array.isArray(r?.candidates) ? r.candidates : []).slice(0, 8).entries()) {
            const cand = record(cc);
            const created = record(cand?.new);
            if (created) {
              const key = typeof created.key === 'string' ? created.key : '';
              const name = text(created.name, 200);
              if (NEW_KEY.test(key) && name && (CREATABLE_TYPES as readonly unknown[]).includes(created.type))
                candidates.push({ key, name, type: created.type as ChronicleCheckViewEntityType });
              else
                c.dropped.push({ what: `${what} row ${j} candidate ${k}`, why: 'new profile needs key, type, name' });
              continue;
            }
            const e = entityRef(
              db,
              cand?.entity_id,
              CHRONICLE_CHECK_VIEW_ENTITY_TYPES,
              c,
              `${what} row ${j} candidate ${k}`,
            );
            if (e) candidates.push(e);
          }
          const sug = r?.suggested;
          const suggested =
            candidates.find((x) => ('id' in x ? x.id === toId(sug) : x.key === sug)) === undefined
              ? null
              : typeof sug === 'string' && NEW_KEY.test(sug)
                ? sug
                : toId(sug);
          rows.push({ statementId: s.id, content: s.content, current, candidates, suggested });
        }
        if (rows.length === 0) {
          c.dropped.push({ what, why: 'no rows left' });
          continue;
        }
        blocks.push({ kind: 'per-statement', id, role, rows });
        break;
      }
      case 'entity-picker': {
        const wanted = Array.isArray(b.types)
          ? (b.types as unknown[]).filter((t): t is ChronicleCheckViewEntityType =>
              (CHRONICLE_CHECK_VIEW_ENTITY_TYPES as readonly unknown[]).includes(t),
            )
          : [];
        const types = wanted.length > 0 ? [...new Set(wanted)] : [...CHRONICLE_CHECK_VIEW_ENTITY_TYPES];
        const recommended: Extract<ChronicleCheckViewBlock, { kind: 'entity-picker' }>['recommended'] = [];
        for (const [k, rr] of (Array.isArray(b.recommended) ? b.recommended : []).slice(0, MAX_RECOMMENDED).entries()) {
          const r = record(rr);
          const label = `${what} recommended ${k}`;
          const reason = text(r?.reason, 200);
          const evidence = evidenceList(db, r?.evidence, c, label);
          if (!reason || evidence.length === 0) {
            c.dropped.push({ what: label, why: 'a recommendation needs a reason and a fragment quote' });
            continue;
          }
          const e = entityRef(db, r?.entity_id, types, c, label);
          if (e && !recommended.some((x) => x.entity.id === e.id)) recommended.push({ entity: e, reason, evidence });
        }
        const targetRole = b.role === 'subject' || b.role === 'object' || b.role === 'holder' ? b.role : null;
        const targetStatements = (Array.isArray(b.statements) ? b.statements : [])
          .map(toId)
          .filter((sid): sid is number => sid !== null && scope.statements.has(sid))
          .slice(0, 20);
        if (Array.isArray(b.statements) && (targetRole === null || targetStatements.length === 0))
          c.dropped.push({ what: `${what} target`, why: 'needs role and statements of this request' });
        blocks.push({
          kind: 'entity-picker',
          id,
          multiple: b.multiple === true,
          types,
          allowCreate: b.allow_create !== false,
          recommended,
          target: targetRole && targetStatements.length > 0 ? { statements: targetStatements, role: targetRole } : null,
        });
        break;
      }
      case 'quote': {
        const fid = toId(b.fragment_id);
        const excerpt = text(b.excerpt, 600);
        const raw_text = fid === null ? null : fragmentText(db, fid);
        if (fid === null || !excerpt || raw_text === null || !squash(raw_text).includes(squash(excerpt))) {
          c.dropped.push({ what, why: 'excerpt must be verbatim from an existing fragment' });
          continue;
        }
        const highlights = (Array.isArray(b.highlights) ? b.highlights : [])
          .filter((h): h is string => typeof h === 'string' && h.trim() !== '' && excerpt.includes(h.trim()))
          .map((h) => h.trim())
          .slice(0, 8);
        blocks.push({ kind: 'quote', fragmentId: fid, excerpt, highlights });
        break;
      }
      case 'followup': {
        const q = text(b.question, 200);
        if (!q) {
          c.dropped.push({ what, why: 'question required' });
          continue;
        }
        const answers = (Array.isArray(b.answers) ? b.answers : [])
          .map((a) => text(a, 40))
          .filter((a): a is string => a !== null)
          .slice(0, 6);
        blocks.push({ kind: 'followup', id, question: q, why: text(b.why, 300), answers });
        break;
      }
      case 'side-finding': {
        const title = text(b.title, 120);
        const detail = text(b.detail, 500);
        if (!title || !detail) {
          c.dropped.push({ what, why: 'title and detail required' });
          continue;
        }
        const entities = (Array.isArray(b.entity_ids) ? b.entity_ids : [])
          .slice(0, 8)
          .map((e, k) => entityRef(db, e, CHRONICLE_CHECK_VIEW_ENTITY_TYPES, c, `${what} entity ${k}`))
          .filter((e): e is ChronicleCheckViewEntity => e !== null);
        const statements = (Array.isArray(b.statement_ids) ? b.statement_ids : [])
          .map(toId)
          .filter(
            (s): s is number => s !== null && db.prepare('SELECT 1 FROM statements WHERE id = ?').get(s) !== undefined,
          )
          .slice(0, 20);
        blocks.push({ kind: 'side-finding', title, detail, entities, statements });
        break;
      }
    }
    if (needsId) blockIds.add(id);
  }
  for (const b of blocks)
    if (b.kind === 'choice')
      for (const o of b.options)
        if (o.opens !== null) {
          const target = blocks.find((x) => 'id' in x && x.id === o.opens);
          if (!target || !OPENABLE.has(target.kind)) {
            c.dropped.push({
              what: `option ${o.id} opens`,
              why: `no per-statement, entity-picker or followup block ${o.opens}`,
            });
            o.opens = null;
            if (!o.steps) {
              o.confirmable = false;
              o.error = 'CHECK_OPTION_NEEDS_INPUT';
            }
          }
        }
  return {
    category,
    customLabel,
    customReason,
    objectTitle,
    tendency,
    blocks: [
      question ?? { kind: 'question', text: row.question.trim().slice(0, 300), objectTitle },
      ...blocks,
      ...changeLists,
    ],
    dropped: c.dropped,
    refs: [...c.refs].sort((a, b) => a - b),
    plans,
  };
}

export function storeHostCheckView(
  db: Database,
  row: RequestRow,
  raw: Record<string, unknown>,
  model: string,
): CheckedView {
  const checked = checkProposedView(db, row, raw);
  db.prepare(
    `INSERT OR REPLACE INTO check_request_views
       (request_id, status, basis, refs, category, custom_label, custom_reason, object_title, tendency, blocks,
        dropped, error, model, generated_at)
     VALUES (?, 'ready', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
  ).run(
    row.id,
    viewBasis(db, row, checked.refs, checked.plans),
    JSON.stringify(checked.refs),
    checked.category,
    checked.customLabel,
    checked.customReason,
    checked.objectTitle,
    checked.tendency,
    JSON.stringify(checked.blocks),
    JSON.stringify(checked.dropped),
    model,
    nowIso(),
  );
  return checked;
}

export function proposeCheckView(argv: string[], _actor: string): { message: string } {
  const requestId = requirePositiveInteger('request_id', Number(argv[0]));
  const raw = record(parse<unknown>(argv[1]));
  if (!raw) throw new ChronicleInvalidInputError('view must be a JSON object');
  const sessionId = argv[2] ?? '';
  if (argv[3] !== 'assistant' || !sessionId)
    throw new ChronicleInvalidInputError('propose-check-view is open only to a check assistant session');
  const assistant = true;
  const db = getWritableDb();
  const view = viewRow(db, requestId);
  const row = requestRow(db, requestId);
  if (!OPEN.includes(row.status)) throw new ChronicleInvalidInputError('CHECK_ALREADY_HANDLED');
  const at = nowIso();
  const currentBasis = view?.run_basis ? currentViewBasis(db, row, view) : null;
  const unable = text(raw.unable, 500);
  if (unable) return { message: JSON.stringify({ requestId, status: 'unchanged', error: unable }) };
  const checked = checkProposedView(db, row, raw, { assistant });
  const basis = viewBasis(db, row, checked.refs, checked.plans);
  if (assistant && !view)
    db.prepare(`INSERT INTO check_request_views (request_id, status) VALUES (?, 'ready')`).run(requestId);
  db.prepare(
    `UPDATE check_request_views SET status = 'ready', basis = ?, refs = ?, category = ?, custom_label = ?, custom_reason = ?,
            object_title = ?, tendency = ?, blocks = ?, dropped = ?, error = NULL, generated_at = ?,
            model = CASE WHEN ? THEN ? ELSE model END, run_basis = CASE WHEN run_basis = ? THEN ? ELSE run_basis END
      WHERE request_id = ?`,
  ).run(
    basis,
    JSON.stringify(checked.refs),
    checked.category,
    checked.customLabel,
    checked.customReason,
    checked.objectTitle,
    checked.tendency,
    JSON.stringify(checked.blocks),
    JSON.stringify(checked.dropped),
    at,
    assistant ? 1 : 0,
    CHECK_ASSISTANT_MODEL,
    currentBasis,
    basis,
    requestId,
  );
  const options = checked.blocks.flatMap((b) =>
    b.kind === 'choice' ? b.options.map((o) => ({ id: o.id, confirmable: o.confirmable, error: o.error })) : [],
  );
  return { message: JSON.stringify({ requestId, status: 'ready', options, dropped: checked.dropped }) };
}

export interface CheckAssistantTurn {
  role: 'user' | 'assistant';
  text: string;
  at: string;
}

export interface CheckAssistantLog {
  id: number;
  sessionId: string;
  reason: string;
  turns: CheckAssistantTurn[];
  endedAt: string;
}

export function recordCheckAssistantLog(argv: string[], actor: string): { message: string } {
  const requestId = requirePositiveInteger('id', Number(argv[0]));
  const [, sessionId = '', reason = '', rawTurns = ''] = argv;
  if (!sessionId || !reason) throw new ChronicleInvalidInputError('session_id and reason required');
  const turns = (parse<unknown[]>(rawTurns) ?? []).flatMap((t): CheckAssistantTurn[] => {
    const r = record(t);
    return r && (r.role === 'user' || r.role === 'assistant') && typeof r.text === 'string'
      ? [{ role: r.role, text: r.text, at: typeof r.at === 'string' ? r.at : '' }]
      : [];
  });
  const db = getWritableDb();
  return db
    .transaction(() => {
      requestRow(db, requestId);
      const prior = db
        .prepare('SELECT id FROM check_assistant_logs WHERE request_id = ? AND session_id = ?')
        .get(requestId, sessionId) as { id: number } | undefined;
      if (prior) return { message: JSON.stringify({ id: requestId, logId: prior.id, recorded: false }) };
      const logId = Number(
        db
          .prepare(
            `INSERT INTO check_assistant_logs (request_id, session_id, reason, turns, ended_at) VALUES (?, ?, ?, ?, ?)`,
          )
          .run(requestId, sessionId, reason.slice(0, 200), JSON.stringify(turns), nowIso()).lastInsertRowid,
      );
      writeAudit(db, actor, {
        action: 'INSERT',
        tableName: 'check_assistant_logs',
        rowId: String(logId),
        reason: `核对请求 #${requestId} 的核对助手会话结束：${reason.slice(0, 200)}`,
        oldValues: null,
        newValues: JSON.stringify({ request_id: requestId, session_id: sessionId, turns: turns.length }),
      });
      return { message: JSON.stringify({ id: requestId, logId, recorded: true }) };
    })
    .immediate();
}

export function recordCheckAssistantSaid(argv: string[], _actor: string): { message: string } {
  const requestId = requirePositiveInteger('id', Number(argv[0]));
  const [, sessionId = '', said = ''] = argv;
  if (!sessionId || !said.trim() || said.length > 2000)
    throw new ChronicleInvalidInputError('session_id and text (at most 2000 characters) required');
  const db = getWritableDb();
  requestRow(db, requestId);
  const id = Number(
    db
      .prepare('INSERT INTO check_assistant_said (request_id, session_id, text, at) VALUES (?, ?, ?, ?)')
      .run(requestId, sessionId, said.trim(), nowIso()).lastInsertRowid,
  );
  return { message: JSON.stringify({ id: requestId, saidId: id }) };
}

export function checkAssistantSaid(db: Database, sessionId: string): string[] {
  try {
    return (
      db.prepare('SELECT text FROM check_assistant_said WHERE session_id = ? ORDER BY id').all(sessionId) as Array<{
        text: string;
      }>
    ).map((r) => r.text);
  } catch {
    return [];
  }
}

export function checkAssistantLogs(db: Database, requestId: number): CheckAssistantLog[] {
  try {
    return (
      db
        .prepare(
          'SELECT id, session_id, reason, turns, ended_at FROM check_assistant_logs WHERE request_id = ? ORDER BY id',
        )
        .all(requestId) as Array<{ id: number; session_id: string; reason: string; turns: string; ended_at: string }>
    ).map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      reason: r.reason,
      turns: parse<CheckAssistantTurn[]>(r.turns) ?? [],
      endedAt: r.ended_at,
    }));
  } catch {
    return [];
  }
}

export function checkViewsOf(db: Database, ids: readonly number[]): Map<number, ViewRow> {
  if (ids.length === 0) return new Map();
  try {
    const rows = db
      .prepare(`SELECT * FROM check_request_views WHERE request_id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(ids)) as ViewRow[];
    return new Map(rows.map((r) => [r.request_id, r]));
  } catch {
    return new Map();
  }
}

export interface CategoryRule {
  label: string;
  action: 'promote' | 'merge';
  category: ChronicleClarificationCategory | null;
}

export function categoryRules(db: Database): CategoryRule[] {
  try {
    return db.prepare('SELECT label, action, category FROM check_categories ORDER BY label').all() as CategoryRule[];
  } catch {
    return [];
  }
}

export function categoryRule(db: Database, label: string): CategoryRule | null {
  return categoryRules(db).find((r) => r.label === label) ?? null;
}

export function settleCheckCategory(argv: string[], actor: string): { message: string } {
  const [rawLabel = '', action = '', target = ''] = argv;
  const label = rawLabel.trim();
  if (!label || label.length > 20) throw new ChronicleInvalidInputError('label required, at most 20 characters');
  if (action !== 'promote' && action !== 'merge')
    throw new ChronicleInvalidInputError('action must be promote or merge');
  const fixed = CHRONICLE_CLARIFICATION_CATEGORIES.filter((x) => x !== 'other') as readonly string[];
  if (action === 'merge' && !fixed.includes(target))
    throw new ChronicleInvalidInputError(`category must be one of ${fixed.join(', ')}`);
  const db = getWritableDb();
  return db
    .transaction(() => {
      const prior = categoryRule(db, label);
      const views = (
        db
          .prepare(`SELECT COUNT(*) AS n FROM check_request_views WHERE category = 'other' AND custom_label = ?`)
          .get(label) as { n: number }
      ).n;
      if (prior && prior.action === action && (prior.category ?? '') === (action === 'merge' ? target : ''))
        return { message: JSON.stringify({ label, action, category: prior.category, views, changed: false }) };
      if (!prior && views === 0) throw new ChronicleInvalidInputError('CHECK_NO_SUCH_CATEGORY');
      const at = nowIso();
      db.prepare(
        `INSERT INTO check_categories (label, action, category, created_at, created_by) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(label) DO UPDATE SET action = excluded.action, category = excluded.category,
           created_at = excluded.created_at, created_by = excluded.created_by`,
      ).run(label, action, action === 'merge' ? target : null, at, actor);
      writeAudit(db, actor, {
        action: prior ? 'UPDATE' : 'INSERT',
        tableName: 'check_categories',
        rowId: label,
        reason: action === 'promote' ? `核对请求类别「${label}」加成一类` : `核对请求类别「${label}」并到 ${target}`,
        oldValues: prior ? JSON.stringify(prior) : null,
        newValues: JSON.stringify({ label, action, category: action === 'merge' ? target : null }),
      });
      if (action === 'merge')
        db.prepare(
          `UPDATE check_request_views SET category = ?, custom_label = NULL, custom_reason = NULL
            WHERE category = 'other' AND custom_label = ?`,
        ).run(target, label);
      return {
        message: JSON.stringify({ label, action, category: action === 'merge' ? target : null, views, changed: true }),
      };
    })
    .immediate();
}

export function settleCheckSideFinding(argv: string[], actor: string): { message: string } {
  const requestId = requirePositiveInteger('id', Number(argv[0]));
  const index = Number(argv[1]);
  const action = argv[2];
  if (!Number.isSafeInteger(index) || index < 0) throw new ChronicleInvalidInputError('index required');
  if (action !== 'open' && action !== 'ignore') throw new ChronicleInvalidInputError('action must be open or ignore');
  const db = getWritableDb();
  return db
    .transaction(() => {
      const prior = db
        .prepare('SELECT action, opened_request_id FROM check_side_findings WHERE request_id = ? AND idx = ?')
        .get(requestId, index) as { action: string; opened_request_id: number | null } | undefined;
      if (prior)
        return {
          message: JSON.stringify({ id: requestId, index, action: prior.action, requestId: prior.opened_request_id }),
        };
      const view = viewRow(db, requestId);
      const sides = (parse<ChronicleCheckViewBlock[]>(view?.blocks) ?? []).filter(
        (b): b is Extract<ChronicleCheckViewBlock, { kind: 'side-finding' }> => b.kind === 'side-finding',
      );
      const side = sides[index];
      if (!side) throw new ChronicleInvalidInputError('CHECK_NO_SUCH_FINDING');
      let opened: number | null = null;
      if (action === 'open') {
        const row = requestRow(db, requestId);
        const live = side.entities.filter((e) => entityRow(db, e.id));
        const pair = live.length === 2 && live[0]!.type === live[1]!.type;
        opened = addClarificationRequest(
          {
            requestType: pair ? 'entity_merge' : 'narrative_conflict',
            riskLevel: 'low',
            question: side.title,
            context: JSON.stringify({
              description: side.detail,
              statement_ids: side.statements,
              from_request: requestId,
            }),
            sourceFragmentIds: row.source_fragment_ids ?? '[]',
            relatedEntityIds: JSON.stringify(live.map((e) => e.id)),
          },
          actor,
        ).id;
      }
      const at = nowIso();
      db.prepare(
        `INSERT INTO check_side_findings (request_id, idx, action, opened_request_id, at, actor) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(requestId, index, action, opened, at, actor);
      writeAudit(db, actor, {
        action: 'INSERT',
        tableName: 'check_side_findings',
        rowId: `${requestId}:${index}`,
        reason:
          action === 'open'
            ? `核对请求 #${requestId} 的顺带发现另开一条核对`
            : `核对请求 #${requestId} 的顺带发现不用管`,
        oldValues: null,
        newValues: JSON.stringify({ action, opened_request_id: opened }),
      });
      return { message: JSON.stringify({ id: requestId, index, action, requestId: opened }) };
    })
    .immediate();
}

function entityRow(db: Database, id: number) {
  return db.prepare('SELECT id FROM entities WHERE id = ? AND merged_into IS NULL').get(id) !== undefined;
}

export const CHECK_VIEW_OPS = {
  'propose-check-view': proposeCheckView,
  'record-check-assistant-log': recordCheckAssistantLog,
  'record-check-assistant-said': recordCheckAssistantSaid,
  'settle-check-category': settleCheckCategory,
  'settle-check-side-finding': settleCheckSideFinding,
};
