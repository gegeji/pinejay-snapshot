import type { Database } from 'better-sqlite3';
import { createHash } from 'node:crypto';

import type { ChronicleCheckPlanLine } from '../../../shared/contracts/shared/chronicle-wire.js';
import { ChronicleInvalidInputError, nowIso } from './helpers.js';
import { mergeEntity, unmergeEntity } from './merges.js';
import { assignOccurrence, setOccurrenceParent } from './occurrences.js';
import {
  addIdentityLink,
  addStatements,
  carryStatementHistory,
  removeIdentityLink,
  reopenIdentityLink,
  resolveIdentityLink,
  restoreRetractedStatement,
  retractStatement,
  setStatementRank,
  STATEMENT_RANKS,
  UNKNOWN_HOLDER,
  USER_ENTITY_ID,
} from './statements.js';
import { deleteEntity, updateField } from './updates-deletes.js';
import { addFragment } from './writes-narrative.js';
import { addEntity } from './writes-structure.js';
import {
  reopenClarificationRequest,
  resolveClarificationRequest,
  updateClarificationRequest,
} from './writes-topics.js';

export const CHECK_PLAN_SQL = `
CREATE TABLE IF NOT EXISTS check_answer_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  answer_id INTEGER NOT NULL REFERENCES clarification_answers(id),
  seq INTEGER NOT NULL,
  op TEXT NOT NULL,
  inverse TEXT NOT NULL,
  rows TEXT NOT NULL,
  created_at TEXT NOT NULL,
  undone_at TEXT,
  UNIQUE (answer_id, seq)
);
`;

export function applyCheckPlanSchema(db: Database): void {
  db.exec(CHECK_PLAN_SQL);
}

export type Ref = number | string;
export const ANSWER_FRAGMENT = 'answer';
export const CREATABLE_TYPES = ['person', 'group', 'place', 'organization'] as const;
export const ALIAS_ATTRIBUTES = ['name', 'addressed_as', 'misheard_as'] as const;
type Rank = (typeof STATEMENT_RANKS)[number];

interface Quote {
  fragment_id: number | typeof ANSWER_FRAGMENT;
  excerpt: string;
  span_start?: number;
  content: string;
  holder_id?: Ref | typeof UNKNOWN_HOLDER;
}

export type PlanStep =
  | { op: 'confirm'; statement: number; prefer?: boolean }
  | { op: 'retract'; statement: number }
  | { op: 'add'; statement: Record<string, unknown> }
  | { op: 'rewrite'; statement: number; set: Record<string, unknown> }
  | { op: 'rank'; statement: number; rank: Rank }
  | { op: 'create'; key: string; type: (typeof CREATABLE_TYPES)[number]; name: string }
  | ({ op: 'member'; action: 'join'; entity: Ref; group: Ref } & Quote)
  | { op: 'member'; action: 'leave'; statement: number }
  | { op: 'merge'; keep: number; gone: number; name?: 'keep' | 'gone' }
  | { op: 'different'; a: number; b: number }
  | ({ op: 'alias'; entity: Ref; attribute: (typeof ALIAS_ATTRIBUTES)[number]; value: string; object_id?: Ref } & Quote)
  | { op: 'occurrence'; statements: number[]; occurrence: number | null }
  | { op: 'occurrence'; occurrence: number; parent: number | null }
  | { op: 'close'; how: 'unknown' | 'ask_later'; days?: number };

const REWRITE_FIELDS = new Set([
  'subject_id',
  'subject_as',
  'object_id',
  'object_as',
  'holder_id',
  'kind',
  'attribute',
  'value',
  'content',
  'excerpt',
  'span_start',
  'valid_from',
  'valid_to',
  'ended',
  'time_text',
  'hedged',
  'occurrence_id',
]);
const REF_FIELDS = ['subject_id', 'object_id', 'holder_id', 'occurrence_id'] as const;
const KEY_RE = /^new[0-9]$/;
const MAX_STEPS = 80;
export const MAX_NEW_ENTITIES = 3;
export const MAX_NEW_GROUPS = 1;
export const MAX_ASK_LATER_DAYS = 365;

const bad = (i: number, op: string, why: string) =>
  new ChronicleInvalidInputError(`CHECK_PLAN_INVALID: step ${i} (${op}): ${why}`);
const refused = (code: string, i: number, op: string, why: string) =>
  new ChronicleInvalidInputError(`${code}: step ${i} (${op}): ${why}`);
const isId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const isRef = (v: unknown): v is Ref => isId(v) || (typeof v === 'string' && KEY_RE.test(v));
const ID_FIELDS = [...REF_FIELDS, 'fragment_id', 'corrects', 'retells'] as const;
function normalizeId(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (t === '') return null;
  if (KEY_RE.test(t) || t === UNKNOWN_HOLDER || t === ANSWER_FRAGMENT || /^#\d+$/.test(t)) return v;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : v;
}
function normalizeIds(item: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const out = { ...item };
  for (const f of fields)
    if (f in out) out[f] = Array.isArray(out[f]) ? (out[f] as unknown[]).map(normalizeId) : normalizeId(out[f]);
  return out;
}
const isText = (v: unknown, max = 2000): v is string => typeof v === 'string' && v.trim() !== '' && v.length <= max;

function parseQuote(i: number, op: string, s: Record<string, unknown>): Quote {
  if (!(isId(s.fragment_id) || s.fragment_id === ANSWER_FRAGMENT)) throw bad(i, op, 'fragment_id required');
  if (!isText(s.excerpt, 400)) throw bad(i, op, 'excerpt required');
  if (!isText(s.content)) throw bad(i, op, 'content required');
  if (s.span_start !== undefined && !(Number.isSafeInteger(s.span_start) && Number(s.span_start) >= 0))
    throw bad(i, op, 'span_start must be a non-negative integer');
  if (s.holder_id !== undefined && !(isRef(s.holder_id) || s.holder_id === UNKNOWN_HOLDER))
    throw bad(i, op, 'holder_id must be a profile or unknown');
  if (s.holder_id === undefined && s.fragment_id !== ANSWER_FRAGMENT)
    throw bad(i, op, 'holder_id required when quoting a fragment');
  return {
    fragment_id: s.fragment_id as Quote['fragment_id'],
    excerpt: s.excerpt as string,
    ...(s.span_start !== undefined ? { span_start: Number(s.span_start) } : {}),
    content: (s.content as string).trim(),
    ...(s.holder_id !== undefined ? { holder_id: s.holder_id as Quote['holder_id'] } : {}),
  };
}

export function parsePlanSteps(raw: unknown): PlanStep[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new ChronicleInvalidInputError('CHECK_PLAN_INVALID: no steps');
  if (raw.length > MAX_STEPS) throw new ChronicleInvalidInputError(`CHECK_PLAN_INVALID: at most ${MAX_STEPS} steps`);
  return raw.map((r, i): PlanStep => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw bad(i, '?', 'must be an object');
    const s = r as Record<string, unknown>;
    const op = String(s.op);
    switch (op) {
      case 'confirm':
        if (!isId(s.statement)) throw bad(i, op, 'statement required');
        return { op, statement: s.statement, ...(s.prefer === true ? { prefer: true } : {}) };
      case 'retract':
        if (!isId(s.statement)) throw bad(i, op, 'statement required');
        return { op, statement: s.statement };
      case 'add':
        if (!s.statement || typeof s.statement !== 'object' || Array.isArray(s.statement))
          throw bad(i, op, 'statement must be an object');
        return { op, statement: normalizeIds(s.statement as Record<string, unknown>, ID_FIELDS) };
      case 'rewrite': {
        if (!isId(s.statement)) throw bad(i, op, 'statement required');
        const set = s.set;
        if (!set || typeof set !== 'object' || Array.isArray(set) || Object.keys(set).length === 0)
          throw bad(i, op, 'set must name at least one field');
        for (const k of Object.keys(set))
          if (!REWRITE_FIELDS.has(k)) throw bad(i, op, `field ${k} cannot be rewritten`);
        return { op, statement: s.statement, set: normalizeIds(set as Record<string, unknown>, REF_FIELDS) };
      }
      case 'rank':
        if (!isId(s.statement)) throw bad(i, op, 'statement required');
        if (!(STATEMENT_RANKS as readonly unknown[]).includes(s.rank)) throw bad(i, op, 'rank must be a rank');
        return { op, statement: s.statement, rank: s.rank as Rank };
      case 'create':
        if (typeof s.key !== 'string' || !KEY_RE.test(s.key)) throw bad(i, op, 'key must be new0-new9');
        if (!(CREATABLE_TYPES as readonly unknown[]).includes(s.type))
          throw bad(i, op, `type must be ${CREATABLE_TYPES.join(', ')}`);
        if (!isText(s.name, 200)) throw bad(i, op, 'name required');
        return { op, key: s.key, type: s.type as (typeof CREATABLE_TYPES)[number], name: s.name.trim() };
      case 'member':
        if (s.action === 'leave') {
          if (!isId(s.statement)) throw bad(i, op, 'statement required');
          return { op, action: 'leave', statement: s.statement };
        }
        if (s.action !== 'join') throw bad(i, op, 'action must be join or leave');
        if (!isRef(s.entity) || !isRef(s.group)) throw bad(i, op, 'entity and group required');
        return { op, action: 'join', entity: s.entity, group: s.group, ...parseQuote(i, op, s) };
      case 'merge':
        if (!isId(s.keep) || !isId(s.gone) || s.keep === s.gone) throw bad(i, op, 'two different profiles required');
        if (s.name !== undefined && s.name !== 'keep' && s.name !== 'gone')
          throw bad(i, op, 'name must be keep or gone');
        return { op, keep: s.keep, gone: s.gone, ...(s.name ? { name: s.name } : {}) };
      case 'different':
        if (!isId(s.a) || !isId(s.b) || s.a === s.b) throw bad(i, op, 'two different profiles required');
        return { op, a: s.a, b: s.b };
      case 'alias':
        if (!isRef(s.entity)) throw bad(i, op, 'entity required');
        if (!(ALIAS_ATTRIBUTES as readonly unknown[]).includes(s.attribute))
          throw bad(i, op, `attribute must be ${ALIAS_ATTRIBUTES.join(', ')}`);
        if (!isText(s.value, 200)) throw bad(i, op, 'value required');
        if (s.object_id !== undefined && !isRef(s.object_id)) throw bad(i, op, 'object_id must be a profile');
        return {
          op,
          entity: s.entity,
          attribute: s.attribute as (typeof ALIAS_ATTRIBUTES)[number],
          value: s.value.trim(),
          ...(s.object_id !== undefined ? { object_id: s.object_id as Ref } : {}),
          ...parseQuote(i, op, s),
        };
      case 'occurrence':
        if (Array.isArray(s.statements)) {
          if (s.statements.length === 0 || s.statements.length > 60 || !s.statements.every(isId))
            throw bad(i, op, 'statements must hold 1-60 statement ids');
          if (s.occurrence !== null && !isId(s.occurrence)) throw bad(i, op, 'occurrence must be an id or null');
          return { op, statements: [...new Set(s.statements as number[])], occurrence: s.occurrence as number | null };
        }
        if (!isId(s.occurrence) || (s.parent !== null && !isId(s.parent)))
          throw bad(i, op, 'statements, or occurrence and parent, required');
        return { op, occurrence: s.occurrence, parent: s.parent as number | null };
      case 'close':
        if (s.how !== 'unknown' && s.how !== 'ask_later') throw bad(i, op, 'how must be unknown or ask_later');
        if (
          s.how === 'ask_later' &&
          !(Number.isSafeInteger(s.days) && Number(s.days) >= 1 && Number(s.days) <= MAX_ASK_LATER_DAYS)
        )
          throw bad(i, op, `days must be 1-${MAX_ASK_LATER_DAYS}`);
        return s.how === 'unknown' ? { op, how: 'unknown' } : { op, how: 'ask_later', days: Number(s.days) };
      default:
        throw bad(i, op, 'unknown step');
    }
  });
}

export interface PlanScope {
  requestId: number;
  statements: ReadonlySet<number>;
  fragments: ReadonlySet<number>;
  maxNewStatements: number;
}

export interface PlanRun {
  scope: PlanScope;
  answerText: string;
  resolution: { status: 'resolved' | 'dismissed' | 'user_unknown'; note: string } | null;
  actor: string;
}

export function requestScope(
  db: Database,
  requestId: number,
  named: Iterable<number>,
  sourceFragments: Iterable<number>,
  extra: Iterable<number>,
  maxNewStatements: number,
): PlanScope {
  const statements = new Set<number>([...named, ...extra]);
  const fragments = new Set<number>(sourceFragments);
  for (const sid of statements) {
    const f = db.prepare('SELECT fragment_id FROM statements WHERE id = ?').get(sid) as
      { fragment_id: number } | undefined;
    if (f) fragments.add(f.fragment_id);
  }
  for (const fid of fragments)
    for (const r of db.prepare('SELECT id FROM statements WHERE fragment_id = ?').all(fid) as Array<{ id: number }>)
      statements.add(r.id);
  return { requestId, statements, fragments, maxNewStatements };
}

interface StatementRow {
  id: number;
  fragment_id: number;
  span_start: number;
  excerpt: string;
  subject_id: number;
  subject_as: string | null;
  kind: string;
  attribute: string | null;
  object_id: number | null;
  object_as: string | null;
  value: string | null;
  content: string;
  occurrence_id: number | null;
  valid_from: string | null;
  valid_to: string | null;
  ended: number;
  time_text: string | null;
  holder_id: number | null;
  hedged: number;
  said_at: string;
  rank: Rank;
  retracted_at: string | null;
}

const statementRow = (db: Database, id: number) =>
  db.prepare('SELECT * FROM statements WHERE id = ?').get(id) as StatementRow | undefined;
const entityRow = (db: Database, id: number) =>
  db.prepare('SELECT id, type, display_name, merged_into FROM entities WHERE id = ?').get(id) as
    { id: number; type: string; display_name: string; merged_into: number | null } | undefined;

function stepTouches(step: PlanStep): { statements: number[]; entities: number[] } {
  const ids = (vs: unknown[]) => vs.filter(isId);
  switch (step.op) {
    case 'confirm':
    case 'retract':
    case 'rank':
      return { statements: [step.statement], entities: [] };
    case 'rewrite':
      return { statements: [step.statement], entities: ids(REF_FIELDS.map((f) => step.set[f])) };
    case 'add':
      return {
        statements: ids([step.statement.corrects, step.statement.retells].flat()),
        entities: ids(REF_FIELDS.map((f) => step.statement[f])),
      };
    case 'create':
    case 'close':
      return { statements: [], entities: [] };
    case 'member':
      return step.action === 'leave'
        ? { statements: [step.statement], entities: [] }
        : { statements: [], entities: ids([step.entity, step.group, step.holder_id]) };
    case 'alias':
      return { statements: [], entities: ids([step.entity, step.object_id, step.holder_id]) };
    case 'merge':
      return { statements: [], entities: [step.keep, step.gone] };
    case 'different':
      return { statements: [], entities: [step.a, step.b] };
    case 'occurrence':
      return 'statements' in step
        ? { statements: step.statements, entities: ids([step.occurrence]) }
        : { statements: [], entities: ids([step.occurrence, step.parent]) };
  }
}

export function checkPlan(db: Database, steps: PlanStep[], scope: PlanScope): void {
  const keys = new Map<string, string>();
  let newStatements = 0;
  let closes = 0;
  let others = 0;
  let groups = 0;
  steps.forEach((step, i) => {
    if (step.op === 'create') {
      if (keys.has(step.key)) throw bad(i, step.op, `key ${step.key} is used twice`);
      keys.set(step.key, step.type);
      if (step.type === 'group') groups++;
      else others++;
    }
  });
  if (others > MAX_NEW_ENTITIES || groups > MAX_NEW_GROUPS)
    throw new ChronicleInvalidInputError(
      `CHECK_PLAN_INVALID: at most ${MAX_NEW_ENTITIES} new profiles and ${MAX_NEW_GROUPS} new group`,
    );
  const seen = new Set<number>();
  steps.forEach((step, i) => {
    const touches = stepTouches(step);
    for (const sid of touches.statements) {
      if (!scope.statements.has(sid)) throw bad(i, step.op, `statement ${sid} is not one this request is about`);
      const row = statementRow(db, sid);
      if (!row) throw bad(i, step.op, `statement ${sid} not found`);
      const changes = step.op !== 'add' && step.op !== 'occurrence';
      if (changes && seen.has(sid)) throw bad(i, step.op, `statement ${sid} is changed by two steps`);
      if (changes) seen.add(sid);
      if (row.retracted_at !== null) throw bad(i, step.op, `statement ${sid} is retracted`);
    }
    for (const eid of touches.entities) {
      const e = entityRow(db, eid);
      if (!e) throw bad(i, step.op, `profile ${eid} not found`);
      if (e.merged_into !== null)
        throw refused('CHECK_PROFILE_MERGED', i, step.op, `profile ${eid} was merged into ${e.merged_into}`);
    }
    const refs: unknown[] =
      step.op === 'add'
        ? REF_FIELDS.map((f) => step.statement[f])
        : step.op === 'rewrite'
          ? REF_FIELDS.map((f) => step.set[f])
          : step.op === 'member' && step.action === 'join'
            ? [step.entity, step.group, step.holder_id]
            : step.op === 'alias'
              ? [step.entity, step.object_id, step.holder_id]
              : [];
    for (const r of refs)
      if (typeof r === 'string' && r !== UNKNOWN_HOLDER && !keys.has(r))
        throw bad(i, step.op, `${r} is not a profile this plan creates`);
    const quoted =
      step.op === 'add'
        ? step.statement.fragment_id
        : (step.op === 'member' && step.action === 'join') || step.op === 'alias'
          ? step.fragment_id
          : undefined;
    if (quoted !== undefined && quoted !== ANSWER_FRAGMENT && !scope.fragments.has(Number(quoted)))
      throw bad(i, step.op, `fragment ${String(quoted)} is not one this request rests on`);
    if (
      step.op === 'add' ||
      step.op === 'alias' ||
      step.op === 'rewrite' ||
      (step.op === 'member' && step.action === 'join')
    )
      newStatements++;
    if (step.op === 'member' && step.action === 'leave') {
      const row = statementRow(db, step.statement)!;
      if (row.attribute !== 'member_of') throw bad(i, step.op, `statement ${step.statement} is not a membership`);
    }
    if (step.op === 'merge') {
      const [k, g] = [entityRow(db, step.keep)!, entityRow(db, step.gone)!];
      if (k.type !== g.type)
        throw refused('CHECK_MERGE_TYPE', i, step.op, `profiles ${step.keep} and ${step.gone} are not the same kind`);
      if (db.prepare('SELECT 1 FROM entities WHERE merged_into = ? LIMIT 1').get(step.gone))
        throw refused('CHECK_MERGE_CHAIN', i, step.op, `profile ${step.gone} already has profiles merged into it`);
    }
    if (step.op === 'close') closes++;
  });
  if (newStatements > scope.maxNewStatements)
    throw new ChronicleInvalidInputError(`CHECK_PLAN_INVALID: at most ${scope.maxNewStatements} new statements`);
  if (closes > 1) throw new ChronicleInvalidInputError('CHECK_PLAN_INVALID: at most one close step');
}

export function planBasis(db: Database, steps: PlanStep[], revision: string | null): string {
  const statements = new Set<number>();
  const entities = new Set<number>();
  for (const s of steps) {
    const t = stepTouches(s);
    t.statements.forEach((x) => statements.add(x));
    t.entities.forEach((x) => entities.add(x));
  }
  const stmtIds = [...statements].sort((a, b) => a - b);
  const entIds = [...entities].sort((a, b) => a - b);
  const stmtById = new Map<number, unknown>();
  if (stmtIds.length > 0) {
    const found = db
      .prepare(`SELECT * FROM statements WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`)
      .all(JSON.stringify(stmtIds)) as Array<{ id: number }>;
    for (const s of found) stmtById.set(s.id, JSON.stringify(s));
  }
  const entById = new Map<number, unknown>();
  if (entIds.length > 0) {
    const found = db
      .prepare(
        `SELECT id, type, display_name, merged_into FROM entities
          WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`,
      )
      .all(JSON.stringify(entIds)) as Array<{ id: number }>;
    for (const e of found) entById.set(e.id, e);
  }
  const rows = [revision, stmtIds.map((id) => stmtById.get(id) ?? null), entIds.map((id) => entById.get(id) ?? null)];
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

export type PlanLine = ChronicleCheckPlanLine;

type Inverse =
  | { op: 'restore'; statement: number }
  | { op: 'retract'; statement: number }
  | { op: 'unrewrite'; old: number; new: number }
  | { op: 'rank'; statement: number; rank: Rank }
  | { op: 'drop-entity'; entity: number }
  | { op: 'unmerge'; ledger: number; keep: number; renamedFrom: string | null }
  | { op: 'undifferent'; link: number; created: boolean }
  | { op: 'refile'; moves: Array<{ statement: number; occurrence: number | null }> }
  | { op: 'reparent'; occurrence: number; parent: number | null }
  | { op: 'reopen'; prior: { status: 'open' | 'asked'; next_ask_after: string | null; resolution_note: string | null } }
  | { op: 'ask-after'; value: string | null };

type RowRef = [table: FingerprintTable, id: number];
interface Done {
  op: string;
  inverse: Inverse;
  rows: RowRef[];
}

export interface PlanResult {
  lines: PlanLine[];
  written: { fragment: number | null; entities: number[]; statements: number[] };
  done: Done[];
}

const PHASE: Record<PlanStep['op'], number> = {
  create: 0,
  add: 1,
  alias: 1,
  rewrite: 1,
  member: 1,
  retract: 3,
  occurrence: 4,
  merge: 5,
  different: 6,
  close: 7,
  rank: 8,
  confirm: 8,
};
const phaseOf = (s: PlanStep) => (s.op === 'member' && s.action === 'leave' ? 3 : PHASE[s.op]);

export function executePlan(db: Database, steps: PlanStep[], run: PlanRun): PlanResult {
  checkPlan(db, steps, run.scope);
  const id = run.scope.requestId;
  const reason = `核对请求 #${id}：用户回答`;
  const lines: PlanLine[] = [];
  const done: Done[] = [];
  const order = steps.map((s, i) => [s, i] as const).sort((a, b) => phaseOf(a[0]) - phaseOf(b[0]) || a[1] - b[1]);
  const keys = new Map<string, number>();
  const ref = (v: unknown) => (typeof v === 'string' && keys.has(v) ? keys.get(v) : v);
  const nameOf = (eid: number) => entityRow(db, eid)?.display_name ?? String(eid);
  const contentOf = (sid: number) => statementRow(db, sid)?.content ?? '';
  let fragment: number | null = null;
  const quotesAnswer = steps.some(
    (s) =>
      (s.op === 'add' && s.statement.fragment_id === ANSWER_FRAGMENT) ||
      ((s.op === 'alias' || (s.op === 'member' && s.action === 'join')) && s.fragment_id === ANSWER_FRAGMENT),
  );
  if (quotesAnswer) {
    if (!run.answerText.trim()) throw new ChronicleInvalidInputError('CHECK_PLAN_INVALID: no answer text to quote');
    fragment = addFragment({ rawText: run.answerText, isSelf: true }, run.actor).id;
  }
  const written = { fragment, entities: [] as number[], statements: [] as number[] };
  const fid = (v: unknown) => (v === ANSWER_FRAGMENT ? fragment : v);
  const addOne = (item: Record<string, unknown>, saidAt?: string) => {
    const id = addStatements([item], reason, run.actor, saidAt ? () => saidAt : undefined).ids[0]!;
    written.statements.push(id);
    return id;
  };
  const quoteItem = (q: Quote) => ({
    fragment_id: fid(q.fragment_id),
    excerpt: q.excerpt,
    ...(q.span_start !== undefined ? { span_start: q.span_start } : {}),
    content: q.content,
    holder_id: q.holder_id === undefined ? USER_ENTITY_ID : ref(q.holder_id),
  });
  const rewrites = new Map<number, number>();
  const dropping = new Set<number>(
    steps.flatMap((s) => (s.op === 'retract' || (s.op === 'member' && s.action === 'leave') ? [s.statement] : [])),
  );
  let historyMoved = false;
  let resolved = false;
  const resolve = (status: 'resolved' | 'dismissed' | 'user_unknown', note: string) => {
    const prior = db
      .prepare('SELECT status, next_ask_after, resolution_note FROM clarification_requests WHERE id = ?')
      .get(id) as { status: 'open' | 'asked'; next_ask_after: string | null; resolution_note: string | null };
    resolveClarificationRequest({ id, status, note, userDecision: true }, run.actor);
    done.push({ op: 'resolve', inverse: { op: 'reopen', prior }, rows: [['clarification_requests', id]] });
    resolved = true;
  };

  const finishRewrites = () => {
    historyMoved = true;
    if (rewrites.size === 0) return;
    carryStatementHistory(db, rewrites, dropping, run.actor);
    for (const [oldId, newId] of rewrites) {
      retractStatement(oldId, `${reason}改写`, run.actor);
      done.push({
        op: 'rewrite',
        inverse: { op: 'unrewrite', old: oldId, new: newId },
        rows: [
          ['statements', oldId],
          ['statements', newId],
        ],
      });
    }
  };
  for (const [step, i] of order) {
    if (phaseOf(step) >= 3 && !historyMoved) finishRewrites();
    if (phaseOf(step) >= 8 && !resolved && run.resolution) resolve(run.resolution.status, run.resolution.note);
    switch (step.op) {
      case 'create': {
        const created = addEntity(
          { type: step.type, canonicalName: step.name, displayName: step.name, rationale: reason },
          run.actor,
        ).id;
        keys.set(step.key, created);
        written.entities.push(created);
        lines.push({ kind: 'create', text: step.name, to: step.type, step: i });
        done.push({ op: 'create', inverse: { op: 'drop-entity', entity: created }, rows: [['entities', created]] });
        break;
      }
      case 'add': {
        const s = step.statement;
        const item: Record<string, unknown> = { ...s, fragment_id: fid(s.fragment_id) };
        for (const f of REF_FIELDS) if (f in s) item[f] = ref(s[f]);
        const sid = addOne(item);
        lines.push({ kind: 'add', text: contentOf(sid), step: i });
        const corrected = stepTouches(step).statements;
        done.push({
          op: 'add',
          inverse: { op: 'retract', statement: sid },
          rows: [['statements', sid], ...corrected.map((c): RowRef => ['statements', c])],
        });
        break;
      }
      case 'alias': {
        const subject = ref(step.entity);
        const sid = addOne({
          ...quoteItem(step),
          subject_id: subject,
          kind: 'fact',
          attribute: step.attribute,
          value: step.value,
          ...(step.object_id !== undefined ? { object_id: ref(step.object_id) } : {}),
        });
        lines.push({ kind: 'alias', text: contentOf(sid), to: step.value, step: i });
        done.push({ op: 'alias', inverse: { op: 'retract', statement: sid }, rows: [['statements', sid]] });
        break;
      }
      case 'member': {
        if (step.action === 'join') {
          const sid = addOne({
            ...quoteItem(step),
            subject_id: ref(step.entity),
            kind: 'fact',
            attribute: 'member_of',
            object_id: ref(step.group),
          });
          lines.push({ kind: 'join', text: contentOf(sid), to: nameOf(Number(ref(step.group))), step: i });
          done.push({ op: 'member', inverse: { op: 'retract', statement: sid }, rows: [['statements', sid]] });
        } else {
          lines.push({ kind: 'leave', text: contentOf(step.statement), step: i });
          retractStatement(step.statement, reason, run.actor);
          done.push({
            op: 'member',
            inverse: { op: 'restore', statement: step.statement },
            rows: [['statements', step.statement]],
          });
        }
        break;
      }
      case 'rewrite': {
        const old = statementRow(db, step.statement)!;
        const item: Record<string, unknown> = {
          fragment_id: old.fragment_id,
          excerpt: old.excerpt,
          span_start: old.span_start,
          subject_id: old.subject_id,
          subject_as: old.subject_as,
          kind: old.kind,
          attribute: old.attribute,
          object_id: old.object_id,
          object_as: old.object_as,
          value: old.value,
          content: old.content,
          occurrence_id: old.occurrence_id,
          valid_from: old.valid_from,
          valid_to: old.valid_to,
          ended: old.ended,
          time_text: old.time_text,
          holder_id: old.holder_id === null ? UNKNOWN_HOLDER : old.holder_id,
          hedged: old.hedged,
        };
        for (const [k, v] of Object.entries(step.set))
          item[k] = (REF_FIELDS as readonly string[]).includes(k) ? ref(v) : v;
        if ('excerpt' in step.set && !('span_start' in step.set)) delete item.span_start;
        const sid = addOne(item, old.said_at);
        rewrites.set(old.id, sid);
        lines.push({ kind: 'rewrite', text: old.content, to: contentOf(sid), step: i });
        break;
      }
      case 'retract': {
        lines.push({ kind: 'retract', text: contentOf(step.statement), step: i });
        retractStatement(step.statement, reason, run.actor);
        done.push({
          op: 'retract',
          inverse: { op: 'restore', statement: step.statement },
          rows: [['statements', step.statement]],
        });
        break;
      }
      case 'occurrence': {
        if ('statements' in step) {
          const moves = step.statements.map((sid) => ({
            statement: sid,
            occurrence: statementRow(db, sid)!.occurrence_id,
          }));
          assignOccurrence(
            { statementIds: step.statements, occurrenceId: step.occurrence, move: true, reason },
            run.actor,
          );
          for (const sid of step.statements)
            lines.push({
              kind: 'occurrence',
              text: contentOf(sid),
              to: step.occurrence === null ? null : nameOf(step.occurrence),
              step: i,
            });
          done.push({
            op: 'occurrence',
            inverse: { op: 'refile', moves },
            rows: step.statements.map((sid): RowRef => ['statements', sid]),
          });
        } else {
          const prior =
            (
              db.prepare('SELECT parent_id FROM occurrence_parents WHERE occurrence_id = ?').get(step.occurrence) as
                { parent_id: number } | undefined
            )?.parent_id ?? null;
          setOccurrenceParent(
            { occurrenceId: step.occurrence, parentId: step.parent, replace: true, reason },
            run.actor,
          );
          lines.push({
            kind: 'occurrence',
            text: nameOf(step.occurrence),
            to: step.parent === null ? null : nameOf(step.parent),
            step: i,
          });
          done.push({
            op: 'occurrence',
            inverse: { op: 'reparent', occurrence: step.occurrence, parent: prior },
            rows: [['occurrence_parents', step.occurrence]],
          });
        }
        break;
      }
      case 'merge': {
        const keepName = nameOf(step.keep);
        const goneName = nameOf(step.gone);
        const message = mergeEntity({ mergedId: step.gone, canonicalId: step.keep, reason }, run.actor).message;
        const ledger = Number(/ledger #(\d+)/.exec(message)?.[1]);
        if (!Number.isSafeInteger(ledger) || ledger <= 0) throw new Error('merge ledger id missing');
        let renamedFrom: string | null = null;
        if (step.name === 'gone' && goneName !== keepName) {
          renamedFrom = keepName;
          updateField({ table: 'entities', id: step.keep, field: 'display_name', value: goneName, reason }, run.actor);
        }
        lines.push({ kind: 'merge', text: goneName, to: renamedFrom ? goneName : keepName, step: i });
        done.push({
          op: 'merge',
          inverse: { op: 'unmerge', ledger, keep: step.keep, renamedFrom },
          rows: [
            ['entities', step.keep],
            ['entities', step.gone],
            ['entity_merges', ledger],
          ],
        });
        break;
      }
      case 'different': {
        const link = addIdentityLink(step.a, step.b, reason, run.actor);
        const created = link.message.startsWith('Identity link added');
        const status = (
          db.prepare('SELECT status FROM entity_identity_links WHERE id = ?').get(link.id) as { status: string }
        ).status;
        if (status === 'same') throw bad(i, step.op, `profiles ${step.a} and ${step.b} were recorded as the same`);
        if (status === 'pending') {
          resolveIdentityLink(link.id, 'different', reason, run.actor);
          done.push({
            op: 'different',
            inverse: { op: 'undifferent', link: link.id, created },
            rows: [['entity_identity_links', link.id]],
          });
        }
        lines.push({ kind: 'different', text: nameOf(step.a), to: nameOf(step.b), step: i });
        break;
      }
      case 'close': {
        lines.push({ kind: 'close', text: step.how, step: i });
        if (step.how === 'unknown') resolve('user_unknown', run.resolution?.note ?? '用户也不清楚，不再问');
        else {
          const prior = (
            db.prepare('SELECT next_ask_after FROM clarification_requests WHERE id = ?').get(id) as {
              next_ask_after: string | null;
            }
          ).next_ask_after;
          const next = new Date(Date.now() + step.days! * 86_400_000).toISOString();
          updateClarificationRequest(
            { id, field: 'next_ask_after', value: next, reason: `${reason}：${step.days} 天后再问` },
            run.actor,
          );
          done.push({
            op: 'close',
            inverse: { op: 'ask-after', value: prior },
            rows: [['clarification_requests', id]],
          });
          resolved = true;
        }
        break;
      }
      case 'rank':
      case 'confirm': {
        const rank: Rank | null = step.op === 'rank' ? step.rank : step.prefer ? 'preferred' : null;
        if (step.op === 'confirm') lines.push({ kind: 'confirm', text: contentOf(step.statement), step: i });
        if (rank === null) break;
        const before = statementRow(db, step.statement)!.rank;
        setStatementRank(
          { id: step.statement, rank, basisStatementId: null, basisClarificationId: id, reason },
          run.actor,
        );
        if (step.op === 'rank') lines.push({ kind: 'rank', text: contentOf(step.statement), to: rank, step: i });
        done.push({
          op: step.op,
          inverse: { op: 'rank', statement: step.statement, rank: before },
          rows: [['statements', step.statement]],
        });
        break;
      }
    }
  }
  if (!historyMoved) finishRewrites();
  if (!resolved && run.resolution) resolve(run.resolution.status, run.resolution.note);
  return { lines, written, done };
}

class DryRun extends Error {}

export function tryPlan(db: Database, steps: PlanStep[], run: PlanRun, after?: () => void): PlanLine[] {
  let lines: PlanLine[] = [];
  try {
    db.transaction(() => {
      lines = executePlan(db, steps, run).lines;
      after?.();
      throw new DryRun();
    })();
  } catch (err) {
    if (!(err instanceof DryRun)) throw err;
  }
  return lines;
}

type FingerprintTable =
  | 'statements'
  | 'entities'
  | 'clarification_requests'
  | 'entity_identity_links'
  | 'entity_merges'
  | 'occurrence_parents';

const FINGERPRINT_SQL: Record<FingerprintTable, string> = {
  statements: 'SELECT * FROM statements WHERE id = ?',
  entities: 'SELECT type, canonical_name, display_name, aliases, merged_into FROM entities WHERE id = ?',
  clarification_requests: 'SELECT status, resolved_at, next_ask_after FROM clarification_requests WHERE id = ?',
  entity_identity_links: 'SELECT * FROM entity_identity_links WHERE id = ?',
  entity_merges: 'SELECT reversed_at FROM entity_merges WHERE id = ?',
  occurrence_parents: 'SELECT parent_id FROM occurrence_parents WHERE occurrence_id = ?',
};

function fingerprint(db: Database, table: FingerprintTable, id: number): string {
  const row = db.prepare(FINGERPRINT_SQL[table]).get(id) ?? null;
  return createHash('sha256').update(JSON.stringify(row)).digest('hex');
}

export function recordPlanInverses(db: Database, answerId: number, done: Done[]): void {
  const insert = db.prepare(
    `INSERT INTO check_answer_steps (answer_id, seq, op, inverse, rows, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const ts = nowIso();
  done.forEach((d, seq) =>
    insert.run(
      answerId,
      seq,
      d.op,
      JSON.stringify(d.inverse),
      JSON.stringify(d.rows.map(([table, id]) => [table, id, fingerprint(db, table, id)])),
      ts,
    ),
  );
}

export function hasPlanInverses(db: Database, answerId: number): boolean {
  return db.prepare('SELECT 1 FROM check_answer_steps WHERE answer_id = ? LIMIT 1').get(answerId) !== undefined;
}

export function undoPlan(db: Database, answerId: number, requestId: number, actor: string): void {
  const rows = db
    .prepare(
      'SELECT id, seq, op, inverse, rows FROM check_answer_steps WHERE answer_id = ? AND undone_at IS NULL ORDER BY seq DESC',
    )
    .all(answerId) as Array<{ id: number; seq: number; op: string; inverse: string; rows: string }>;
  if (rows.length === 0) throw new ChronicleInvalidInputError('CHECK_NOTHING_TO_UNDO');
  for (const r of rows)
    for (const [table, id, fp] of JSON.parse(r.rows) as Array<[FingerprintTable, number, string]>)
      if (fingerprint(db, table, id) !== fp)
        throw new ChronicleInvalidInputError(`CHECK_UNDO_CHANGED: ${table}#${id} was written after this answer`);
  const reason = `撤销核对请求 #${requestId} 的回答`;
  for (const r of rows) {
    const inv = JSON.parse(r.inverse) as Inverse;
    switch (inv.op) {
      case 'restore':
        restoreRetractedStatement(inv.statement, reason, actor);
        break;
      case 'retract':
        retractStatement(inv.statement, reason, actor);
        break;
      case 'unrewrite':
        restoreRetractedStatement(inv.old, reason, actor);
        carryStatementHistory(db, new Map([[inv.new, inv.old]]), new Set(), actor);
        retractStatement(inv.new, reason, actor);
        break;
      case 'rank':
        setStatementRank(
          { id: inv.statement, rank: inv.rank, basisStatementId: null, basisClarificationId: requestId, reason },
          actor,
        );
        break;
      case 'drop-entity': {
        const named = db
          .prepare(`SELECT 1 FROM statements WHERE ? IN (subject_id, object_id, holder_id, occurrence_id) LIMIT 1`)
          .get(inv.entity);
        const parts = db
          .prepare('SELECT 1 FROM occurrence_parents WHERE ? IN (occurrence_id, parent_id) LIMIT 1')
          .get(inv.entity);
        const merged = db.prepare('SELECT 1 FROM entities WHERE merged_into = ? LIMIT 1').get(inv.entity);
        if (!named && !parts && !merged) deleteEntity({ id: inv.entity, reason }, actor);
        break;
      }
      case 'unmerge':
        if (inv.renamedFrom !== null)
          updateField(
            { table: 'entities', id: inv.keep, field: 'display_name', value: inv.renamedFrom, reason },
            actor,
          );
        unmergeEntity({ mergeId: inv.ledger, reason }, actor);
        break;
      case 'undifferent':
        if (inv.created) {
          reopenIdentityLink(inv.link, reason, actor);
          removeIdentityLink(inv.link, reason, actor);
        } else reopenIdentityLink(inv.link, reason, actor);
        break;
      case 'refile': {
        const by = new Map<number | null, number[]>();
        for (const m of inv.moves) by.set(m.occurrence, [...(by.get(m.occurrence) ?? []), m.statement]);
        for (const [occurrence, ids] of by)
          assignOccurrence({ statementIds: ids, occurrenceId: occurrence, move: true, reason }, actor);
        break;
      }
      case 'reparent':
        setOccurrenceParent({ occurrenceId: inv.occurrence, parentId: inv.parent, replace: true, reason }, actor);
        break;
      case 'reopen':
        reopenClarificationRequest(requestId, reason, actor, inv.prior);
        break;
      case 'ask-after':
        updateClarificationRequest(
          { id: requestId, field: 'next_ask_after', value: inv.value ?? 'NULL', reason },
          actor,
        );
        break;
    }
    db.prepare('UPDATE check_answer_steps SET undone_at = ? WHERE id = ?').run(nowIso(), r.id);
  }
}
