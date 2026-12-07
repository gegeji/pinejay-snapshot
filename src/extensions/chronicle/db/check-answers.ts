import type { Database } from 'better-sqlite3';
import { createHash } from 'node:crypto';

import { snapshotById, writeAudit } from './audit.js';
import {
  applyCheckPlanSchema,
  executePlan,
  hasPlanInverses,
  parsePlanSteps,
  planBasis,
  recordPlanInverses,
  requestScope,
  tryPlan,
  undoPlan,
  type PlanLine,
  type PlanRun,
  type PlanStep,
} from './check-plan.js';
import type { ChronicleCheckView, ChronicleCheckViewBlock } from '../../../shared/contracts/shared/chronicle-wire.js';
import { CREATABLE_TYPES, type Ref } from './check-plan.js';
import { issueAnswerState } from './check-issues.js';
import { effectiveView, mergeSteps, viewForChoice } from './check-template-view.js';
import { applyCheckViewSchema } from './check-views.js';
import { getReadonlyDb, getWritableDb } from './connection.js';
import { ChronicleInvalidInputError, nowIso, requirePositiveInteger } from './helpers.js';
import { unmergeEntity } from './merges.js';
import { ATTRIBUTE_BY_KEY, UNKNOWN_HOLDER, setStatementRank } from './statements.js';
import { updateField } from './updates-deletes.js';
import { applyUserFactSchema, recordUserFact } from './user-facts.js';
import { reopenClarificationRequest } from './writes-topics.js';

export { ANSWER_FRAGMENT } from './check-plan.js';

export const CHECK_ANSWERS_SQL = `
CREATE TABLE IF NOT EXISTS clarification_answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL,
  choice TEXT NOT NULL,
  input TEXT,
  plan TEXT,
  state TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  session_id TEXT,
  task_id TEXT,
  error TEXT,
  result TEXT,
  created_at TEXT NOT NULL,
  applied_at TEXT,
  undone_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_clarification_answers_op ON clarification_answers(request_id, operation_id);
CREATE INDEX IF NOT EXISTS idx_clarification_answers_request ON clarification_answers(request_id, id);
CREATE TABLE IF NOT EXISTS check_switches (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
`;

export function applyCheckAnswerSchema(db: Database): void {
  db.exec(CHECK_ANSWERS_SQL);
  db.exec(`DELETE FROM check_switches WHERE key IN ('check_answers.mode', 'check_answers.first_batch_after')`);
  applyCheckPlanSchema(db);
  applyCheckViewSchema(db);
  applyUserFactSchema(db);
}

export const MERGE_REQUEST_TYPES = ['entity_merge', 'person_merge', 'organization_identity'];

export interface RequestRow {
  id: number;
  request_type: string;
  status: string;
  question: string;
  context: string | null;
  source_fragment_ids: string | null;
  related_entity_ids: string | null;
  resolution_note: string | null;
}

function parse<T>(raw: string | null | undefined): T | null {
  try {
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function requestRow(db: Database, id: number): RequestRow {
  const row = db.prepare('SELECT * FROM clarification_requests WHERE id = ?').get(id) as RequestRow | undefined;
  if (!row) throw new Error(`clarification_request#${id} not found`);
  return row;
}

export function requestStatementIds(db: Database, row: Pick<RequestRow, 'context'>): number[] {
  const ctx = parse<Record<string, unknown>>(row.context) ?? {};
  const ids = new Set<number>();
  const add = (v: unknown) => {
    const n = Number(v);
    if (Number.isSafeInteger(n) && n > 0) ids.add(n);
  };
  add(ctx.statement_id);
  if (Array.isArray(ctx.statement_ids)) ctx.statement_ids.forEach(add);
  const caseId = Number(ctx.finding_case_id);
  if (ids.size === 0 && Number.isSafeInteger(caseId) && caseId > 0) {
    const c = db.prepare('SELECT target_id FROM finding_cases WHERE id = ?').get(caseId) as
      { target_id: string } | undefined;
    if (c) add(c.target_id);
  }
  return [...ids];
}

export interface LiveStatement {
  id: number;
  content: string;
  fragment_id: number;
  subject_id: number;
  attribute: string | null;
}

export function requestStatement(db: Database, row: Pick<RequestRow, 'context'>): LiveStatement | null {
  const ids = requestStatementIds(db, row);
  if (ids.length !== 1) return null;
  return (
    (db
      .prepare(
        'SELECT id, content, fragment_id, subject_id, attribute FROM statements WHERE id = ? AND retracted_at IS NULL',
      )
      .get(ids[0]) as LiveStatement | undefined) ?? null
  );
}

export function requestGroup(
  db: Database,
  row: Pick<RequestRow, 'request_type' | 'related_entity_ids' | 'context'>,
): number | null {
  if (requestStatementIds(db, row).length > 0 || requestPair(db, row)) return null;
  const pending = parse<{ pending_statements?: unknown }>(row.context)?.pending_statements;
  if (Array.isArray(pending) && pending.length > 0) return null;
  const ids = [...new Set((parse<unknown[]>(row.related_entity_ids) ?? []).map(Number))].filter(
    (n) => Number.isSafeInteger(n) && n > 0,
  );
  if (ids.length === 0) return null;
  const groups = db
    .prepare(
      `SELECT id FROM entities WHERE id IN (${ids.map(() => '?').join(',')}) AND type = 'group' AND merged_into IS NULL`,
    )
    .all(...ids) as Array<{ id: number }>;
  return groups.length === 1 ? groups[0]!.id : null;
}

export function namingStatementIds(db: Database, entityId: number): number[] {
  return (
    db
      .prepare(
        `SELECT id FROM statements WHERE retracted_at IS NULL AND ? IN (subject_id, object_id, holder_id) ORDER BY id`,
      )
      .all(entityId) as Array<{ id: number }>
  ).map((r) => r.id);
}

export function requestPair(
  db: Database,
  row: Pick<RequestRow, 'request_type' | 'related_entity_ids' | 'context'>,
): [number, number] | null {
  if (!MERGE_REQUEST_TYPES.includes(row.request_type)) return null;
  const pending = parse<{ pending_statements?: unknown }>(row.context)?.pending_statements;
  if (Array.isArray(pending) && pending.length > 0) return null;
  const ids = [...new Set((parse<unknown[]>(row.related_entity_ids) ?? []).map(Number))].filter(
    (n) => Number.isSafeInteger(n) && n > 0,
  );
  if (ids.length !== 2) return null;
  const rows = db
    .prepare('SELECT id, type FROM entities WHERE id IN (?, ?) AND merged_into IS NULL')
    .all(ids[0], ids[1]) as Array<{ id: number; type: string }>;
  if (rows.length !== 2 || rows[0]!.type !== rows[1]!.type) return null;
  return [ids[0]!, ids[1]!];
}

export function answerRevision(db: Database, id: number): string | null {
  const s = issueAnswerState(db, id);
  if (!s) return null;
  const row = requestRow(db, id);
  const ids = requestStatementIds(db, row);
  const statements = ids.map((sid) => db.prepare('SELECT * FROM statements WHERE id = ?').get(sid) ?? null);
  const readings = ids.length === 1 ? verifyReadings(db, ids[0]!) : [];
  const pair = requestPair(db, row);
  const profiles = pair
    ? {
        entities: db
          .prepare('SELECT id, display_name, type, merged_into FROM entities WHERE id IN (?, ?) ORDER BY id')
          .all(pair[0], pair[1]),
        facts: pairFacts(db, pair, singleValuedAttribute),
        statements: pair.map((e) => liveStatementTotal(db, e)),
      }
    : null;
  const groupId = pair ? null : requestGroup(db, row);
  const group =
    groupId === null
      ? null
      : {
          entity: db.prepare('SELECT id, display_name, type, merged_into FROM entities WHERE id = ?').get(groupId),
          statements: namingStatementIds(db, groupId).map((sid) =>
            db.prepare('SELECT * FROM statements WHERE id = ?').get(sid),
          ),
        };
  const parts: unknown[] = [s.revision, statements, readings, profiles];
  if (group) parts.push(group);
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function verifyReadings(db: Database, statementId: number): string[] {
  try {
    const rec = db
      .prepare(
        `SELECT detail FROM check_records WHERE check_kind = 'statement_verify' AND target_id = ?
          ORDER BY id DESC LIMIT 1`,
      )
      .get(String(statementId)) as { detail: string | null } | undefined;
    const detail = parse<{ points?: Array<{ readings?: unknown }> }>(rec?.detail);
    const out: string[] = [];
    for (const p of detail?.points ?? [])
      if (Array.isArray(p.readings))
        for (const r of p.readings) if (typeof r === 'string' && r.trim()) out.push(r.trim());
    return [...new Set(out)].slice(0, 5);
  } catch {
    return [];
  }
}

export type RowPick = number | string;

export type AnswerChoice =
  | { kind: 'option'; option: string; also?: string[]; source: ViewSource }
  | { kind: 'rows'; block: string; picks: Record<string, RowPick>; source: ViewSource }
  | { kind: 'pick'; block: string; picks: PickedEntity[]; source: ViewSource }
  | { kind: 'merge'; keep: number; picks: Record<string, number>; source: 'template' }
  | { kind: 'rewrite'; text: string; about?: string };

type ViewSource = 'generated' | 'template';
export type PickedEntity = { id: number } | { new: { name: string; type: (typeof CREATABLE_TYPES)[number] } };

const BLOCK_ID = /^[a-z0-9_-]{1,40}$/;

function parseChoice(raw: string): AnswerChoice {
  const c = parse<Record<string, unknown>>(raw);
  const kind = c?.kind;
  const bad = () => new ChronicleInvalidInputError('invalid choice');
  if (kind === 'rewrite') {
    if (typeof c!.text !== 'string' || !c!.text.trim() || c!.text.length > 2000) throw bad();
    const about = typeof c!.about === 'string' && c!.about.trim() ? c!.about.trim().slice(0, 300) : null;
    return { kind, text: c!.text.trim(), ...(about ? { about } : {}) };
  }
  const source = c?.source === 'template' ? 'template' : c?.source === 'generated' ? 'generated' : null;
  if (!source) throw bad();
  if (kind === 'option') {
    const id = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9]{1,8}$/.test(v);
    if (!id(c!.option)) throw bad();
    if (c!.also !== undefined && !(Array.isArray(c!.also) && c!.also.length <= 6 && c!.also.every(id))) throw bad();
    return { kind, option: c!.option, ...(Array.isArray(c!.also) ? { also: c!.also as string[] } : {}), source };
  }
  if (kind === 'rows') {
    if (typeof c!.block !== 'string' || !BLOCK_ID.test(c!.block)) throw bad();
    const given = c!.picks;
    if (!given || typeof given !== 'object' || Array.isArray(given)) throw bad();
    const picks: Record<string, RowPick> = {};
    for (const [k, v] of Object.entries(given as Record<string, unknown>)) {
      if (!/^[1-9][0-9]{0,11}$/.test(k)) throw bad();
      if (v === 'unknown' || v === 'retract' || (typeof v === 'string' && /^new[0-9]$/.test(v))) picks[k] = v;
      else if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) picks[k] = v;
      else throw bad();
    }
    return { kind, block: c!.block, picks, source };
  }
  if (kind === 'pick') {
    if (typeof c!.block !== 'string' || !BLOCK_ID.test(c!.block) || !Array.isArray(c!.picks)) throw bad();
    const picks: PickedEntity[] = [];
    for (const p of (c!.picks as unknown[]).slice(0, 8)) {
      const o = p && typeof p === 'object' ? (p as Record<string, unknown>) : null;
      const created = o?.new && typeof o.new === 'object' ? (o.new as Record<string, unknown>) : null;
      if (created) {
        const name = typeof created.name === 'string' ? created.name.trim() : '';
        if (!name || name.length > 200 || !(CREATABLE_TYPES as readonly unknown[]).includes(created.type)) throw bad();
        picks.push({ new: { name, type: created.type as (typeof CREATABLE_TYPES)[number] } });
      } else if (typeof o?.id === 'number' && Number.isSafeInteger(o.id) && o.id > 0) picks.push({ id: o.id });
      else throw bad();
    }
    if (picks.length === 0) throw bad();
    return { kind, block: c!.block, picks, source };
  }
  if (kind === 'merge' && source === 'template' && Number.isSafeInteger(c!.keep)) {
    const picks: Record<string, number> = {};
    const given = c!.picks;
    if (given && typeof given === 'object' && !Array.isArray(given))
      for (const [k, v] of Object.entries(given))
        if (/^[a-z_]{1,40}$/.test(k) && Number.isSafeInteger(v)) picks[k] = Number(v);
    return { kind, keep: Number(c!.keep), picks, source };
  }
  throw bad();
}

interface AnswerRow {
  id: number;
  request_id: number;
  choice: string;
  input: string | null;
  plan: string | null;
  state: string;
  operation_id: string;
  session_id: string | null;
  task_id: string | null;
  result: string | null;
}

function insertAnswer(
  db: Database,
  requestId: number,
  choice: AnswerChoice,
  state: string,
  operationId: string,
  actor: string,
  plan: unknown,
): number {
  return Number(
    db
      .prepare(
        `INSERT INTO clarification_answers (request_id, choice, input, plan, state, operation_id, actor, created_at, applied_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        requestId,
        choice.kind,
        JSON.stringify(choice),
        plan === null ? null : JSON.stringify(plan),
        state,
        operationId,
        actor,
        nowIso(),
        state === 'applied' ? nowIso() : null,
      ).lastInsertRowid,
  );
}

function setAnswer(
  db: Database,
  id: number,
  fields: Partial<Record<keyof AnswerRow | 'error' | 'applied_at' | 'undone_at', string | null>>,
  actor: string,
): void {
  const old = snapshotById(db, 'clarification_answers', id);
  const keys = Object.keys(fields);
  db.prepare(`UPDATE clarification_answers SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({
    ...fields,
    id,
  });
  writeAudit(db, actor, {
    action: 'UPDATE',
    tableName: 'clarification_answers',
    rowId: String(id),
    reason: `check answer ${fields.state ?? 'update'}`,
    oldValues: old,
    newValues: snapshotById(db, 'clarification_answers', id),
  });
}

const OPEN = ['open', 'asked'];

export function answerCheckIssue(argv: string[], actor: string): { message: string } {
  const id = requirePositiveInteger('id', Number(argv[0]));
  const [, revision = '', rawChoice = '', operationId = ''] = argv;
  if (!/^[a-zA-Z0-9-]{8,80}$/.test(operationId)) throw new ChronicleInvalidInputError('operation_id required');
  const choice = parseChoice(rawChoice);
  const db = getWritableDb();
  return db
    .transaction(() => {
      const prior = db
        .prepare('SELECT id, state FROM clarification_answers WHERE request_id = ? AND operation_id = ?')
        .get(id, operationId) as { id: number; state: string } | undefined;
      if (prior) return { message: JSON.stringify({ id, answerId: prior.id, state: prior.state }) };
      const current = answerRevision(db, id);
      if (!current) throw new Error(`clarification_request#${id} not found`);
      if (current !== revision) throw new ChronicleInvalidInputError('CHECK_CONTENT_CHANGED');
      const row = requestRow(db, id);
      if (!OPEN.includes(row.status)) throw new ChronicleInvalidInputError('CHECK_ALREADY_HANDLED');

      const planned = choice.kind === 'rewrite' ? { say: rewriteMessage(choice) } : choicePlan(db, row, choice);
      if ('say' in planned)
        return {
          message: JSON.stringify({
            id,
            state: 'assistant',
            say: planned.say,
            ...(choice.kind === 'rewrite' && !quickAnswer(db, row, choice.text) ? { typed: choice.text } : {}),
          }),
        };
      const planLines = tryPlan(db, planned.steps, planRun(db, row, planned.answer ?? '', actor, DRY_RUN));
      const answerId = insertAnswer(db, id, choice, 'preview', operationId, actor, {
        text: planned.answer ?? '',
        draft: null,
        label: planned.label,
        source: choice.kind === 'rewrite' ? null : choice.source,
        steps: planned.steps,
        lines: draftLines(planLines),
        planLines,
        basis: planBasis(db, planned.steps, answerRevision(db, id)),
      });
      return { message: JSON.stringify({ id, answerId, state: 'preview', lines: planLines }) };
    })
    .immediate();
}

type Planned = { steps: PlanStep[]; label: string; answer?: string } | { say: string };

function quickAnswer(db: Database, row: RequestRow, text: string): boolean {
  return effectiveView(db, row).blocks.some((b) => b.kind === 'followup' && b.answers.includes(text));
}

function rewriteMessage(choice: Extract<AnswerChoice, { kind: 'rewrite' }>): string {
  return choice.about ? `回答追问「${choice.about}」：${choice.text}` : `补充：${choice.text}`;
}

function blockOf<K extends ChronicleCheckViewBlock['kind']>(
  view: ChronicleCheckView,
  kind: K,
  id: string,
): Extract<ChronicleCheckViewBlock, { kind: K }> {
  const b = view.blocks.find((x) => x.kind === kind && 'id' in x && x.id === id);
  if (!b) throw new ChronicleInvalidInputError('CHECK_NO_SUCH_BLOCK');
  return b as Extract<ChronicleCheckViewBlock, { kind: K }>;
}

function choicePlan(db: Database, row: RequestRow, choice: Exclude<AnswerChoice, { kind: 'rewrite' }>): Planned {
  const view = viewForChoice(db, row, choice.source);
  switch (choice.kind) {
    case 'option': {
      const block = view.blocks.find(
        (b): b is Extract<ChronicleCheckViewBlock, { kind: 'choice' }> =>
          b.kind === 'choice' && b.options.some((o) => o.id === choice.option),
      );
      if (!block) throw new ChronicleInvalidInputError('CHECK_NO_SUCH_OPTION');
      const ids = [choice.option, ...(choice.also ?? [])];
      if (ids.length > 1 && !block.multiple) throw new ChronicleInvalidInputError('CHECK_BAD_PICK');
      const picked = [...new Set(ids)].map((oid) => {
        const o = block.options.find((x) => x.id === oid);
        if (!o) throw new ChronicleInvalidInputError('CHECK_NO_SUCH_OPTION');
        return o;
      });
      if (picked.length === 1 && picked[0]!.draft)
        return { say: `选了「${picked[0]!.label}」：${picked[0]!.draft}，按这个说法拟改动` };
      for (const o of picked)
        if (!o.confirmable || !o.steps) throw new ChronicleInvalidInputError('CHECK_OPTION_NOT_CONFIRMABLE');
      const answers = [...new Set(picked.map((o) => o.answer).filter((a): a is string => !!a))];
      if (answers.length > 1) throw new ChronicleInvalidInputError('CHECK_BAD_PICK');
      return {
        steps: parsePlanSteps(picked.flatMap((o) => o.steps!)),
        label: picked.map((o) => o.label).join('、'),
        ...(answers.length ? { answer: answers[0] } : {}),
      };
    }
    case 'merge': {
      const pair = requestPair(db, row);
      if (!pair) throw new ChronicleInvalidInputError('CHECK_NO_PAIR');
      return { steps: mergeSteps(db, pair, choice.keep, choice.picks), label: '是同一个人，合并' };
    }
    case 'rows':
      return { steps: rowSteps(db, blockOf(view, 'per-statement', choice.block), choice.picks), label: '逐条定' };
    case 'pick': {
      const block = blockOf(view, 'entity-picker', choice.block);
      if (!block.multiple && choice.picks.length > 1) throw new ChronicleInvalidInputError('CHECK_BAD_PICK');
      const named = choice.picks.map((p) => pickedEntity(db, p, block.types));
      if (!block.target)
        return {
          say: `在「${block.id}」里搜索并选了：${named.map((p) => (typeof p.ref === 'number' ? `${p.name}（#${p.ref}）` : `新建「${p.name}」`)).join('、')}`,
        };
      return { steps: pickSteps(db, block.target, named), label: `选了 ${named.map((p) => p.name).join('、')}` };
    }
  }
}

function liveEntity(db: Database, id: number, types: readonly string[]) {
  const e = db.prepare('SELECT id, type, display_name FROM entities WHERE id = ? AND merged_into IS NULL').get(id) as
    { id: number; type: string; display_name: string } | undefined;
  if (!e || !types.includes(e.type)) throw new ChronicleInvalidInputError('CHECK_BAD_PICK');
  return e;
}

function pickedEntity(
  db: Database,
  p: PickedEntity,
  types: readonly string[],
): { ref: Ref; name: string; create?: PlanStep } {
  if ('id' in p) return { ref: p.id, name: liveEntity(db, p.id, types).display_name };
  if (!types.includes(p.new.type)) throw new ChronicleInvalidInputError('CHECK_BAD_PICK');
  return { ref: 'new0', name: p.new.name, create: { op: 'create', key: 'new0', type: p.new.type, name: p.new.name } };
}

const ROLE_FIELD = { subject: 'subject_id', object: 'object_id', holder: 'holder_id' } as const;

function statementCopy(old: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of [
    'fragment_id',
    'excerpt',
    'span_start',
    'subject_id',
    'subject_as',
    'kind',
    'attribute',
    'object_id',
    'object_as',
    'value',
    'content',
    'occurrence_id',
    'valid_from',
    'valid_to',
    'ended',
    'time_text',
    'holder_id',
    'hedged',
  ])
    out[k] = old[k];
  if (out.holder_id === null) out.holder_id = UNKNOWN_HOLDER;
  return out;
}

function pickSteps(
  db: Database,
  target: { statements: number[]; role: 'subject' | 'holder' | 'object' },
  picked: Array<{ ref: Ref; create?: PlanStep }>,
): PlanStep[] {
  const steps: unknown[] = [];
  const keys = new Set<string>();
  picked.forEach((p, i) => {
    if (!p.create) return;
    const key = `new${keys.size}`;
    keys.add(key);
    steps.push({ ...p.create, key });
    picked[i] = { ref: key };
  });
  const field = ROLE_FIELD[target.role];
  for (const sid of target.statements) {
    const old = db.prepare('SELECT * FROM statements WHERE id = ? AND retracted_at IS NULL').get(sid) as
      Record<string, unknown> | undefined;
    if (!old) throw new ChronicleInvalidInputError('CHECK_CONTENT_CHANGED');
    const [first, ...more] = picked;
    if (old[field] !== first!.ref) steps.push({ op: 'rewrite', statement: sid, set: { [field]: first!.ref } });
    for (const p of more) steps.push({ op: 'add', statement: { ...statementCopy(old), [field]: p.ref } });
  }
  if (steps.length === 0) throw new ChronicleInvalidInputError('CHECK_NOTHING_TO_CHANGE');
  return parsePlanSteps(steps);
}

function rowSteps(
  db: Database,
  block: Extract<ChronicleCheckViewBlock, { kind: 'per-statement' }>,
  picks: Record<string, RowPick>,
): PlanStep[] {
  const steps: unknown[] = [];
  const created = new Set<string>();
  for (const r of block.rows) {
    const pick = picks[String(r.statementId)];
    if (pick === undefined) throw new ChronicleInvalidInputError('CHECK_PICKS_INCOMPLETE');
    const allow = r.allow ?? [];
    if (pick === 'retract') {
      if (!allow.includes('retract')) throw new ChronicleInvalidInputError('CHECK_BAD_PICK');
      steps.push({ op: 'retract', statement: r.statementId });
      continue;
    }
    const old = db.prepare('SELECT * FROM statements WHERE id = ? AND retracted_at IS NULL').get(r.statementId) as
      Record<string, unknown> | undefined;
    if (!old) throw new ChronicleInvalidInputError('CHECK_CONTENT_CHANGED');
    const fields =
      block.role === 'any'
        ? Object.values(ROLE_FIELD).filter((f) => r.current !== null && old[f] === r.current.id)
        : [ROLE_FIELD[block.role]];
    if (fields.length === 0) throw new ChronicleInvalidInputError('CHECK_CONTENT_CHANGED');
    let value: Ref | typeof UNKNOWN_HOLDER;
    if (pick === 'unknown') {
      if (!allow.includes('unknown') || fields.some((f) => f !== 'holder_id'))
        throw new ChronicleInvalidInputError('CHECK_BAD_PICK');
      value = UNKNOWN_HOLDER;
    } else if (typeof pick === 'string') {
      const cand = r.candidates.find((c) => 'key' in c && c.key === pick);
      if (!cand || !('key' in cand)) throw new ChronicleInvalidInputError('CHECK_BAD_PICK');
      if (!created.has(cand.key)) {
        created.add(cand.key);
        steps.unshift({ op: 'create', key: cand.key, type: cand.type, name: cand.name });
      }
      value = cand.key;
    } else {
      liveEntity(db, pick, ['person', 'group']);
      value = pick;
    }
    const set: Record<string, unknown> = {};
    for (const f of fields) if (old[f] !== value) set[f] = value;
    if (Object.keys(set).length > 0) steps.push({ op: 'rewrite', statement: r.statementId, set });
  }
  for (const sid of block.retract ?? []) {
    const s = db.prepare('SELECT attribute FROM statements WHERE id = ? AND retracted_at IS NULL').get(sid) as
      { attribute: string | null } | undefined;
    if (!s) continue;
    steps.push(
      s.attribute === 'member_of'
        ? { op: 'member', action: 'leave', statement: sid }
        : { op: 'retract', statement: sid },
    );
  }
  if (steps.length === 0) throw new ChronicleInvalidInputError('CHECK_NOTHING_TO_CHANGE');
  return parsePlanSteps(steps);
}

export interface PairFact {
  attribute: string;
  values: [string[], string[]];
  conflict: boolean;
}

export function pairFacts(
  db: Database,
  pair: [number, number],
  singleValued: (attribute: string) => boolean,
): PairFact[] {
  const rows = db
    .prepare(
      `SELECT s.subject_id, s.attribute, COALESCE(o.display_name, s.value) AS value
         FROM statements s LEFT JOIN entities o ON o.id = s.object_id
        WHERE s.subject_id IN (?, ?) AND s.attribute IS NOT NULL AND s.retracted_at IS NULL
          AND COALESCE(s.rank, 'normal') != 'deprecated'
        ORDER BY s.id`,
    )
    .all(pair[0], pair[1]) as Array<{ subject_id: number; attribute: string; value: string | null }>;
  const by = new Map<string, [Set<string>, Set<string>]>();
  for (const r of rows) {
    if (!r.value) continue;
    const slot = by.get(r.attribute) ?? [new Set<string>(), new Set<string>()];
    slot[r.subject_id === pair[0] ? 0 : 1].add(r.value);
    by.set(r.attribute, slot);
  }
  return [...by.entries()].map(([attribute, [a, b]]) => {
    const values: [string[], string[]] = [[...a], [...b]];
    const conflict =
      singleValued(attribute) && a.size > 0 && b.size > 0 && [...a].sort().join('\n') !== [...b].sort().join('\n');
    return { attribute, values, conflict };
  });
}

export function liveStatementTotal(db: Database, entityId: number): number {
  return (
    db
      .prepare(`SELECT COUNT(*) AS n FROM statements WHERE retracted_at IS NULL AND (subject_id = ? OR object_id = ?)`)
      .get(entityId, entityId) as { n: number }
  ).n;
}

const singleValuedAttribute = (attribute: string) => ATTRIBUTE_BY_KEY.get(attribute)?.singleValued === true;

function pairFactStatements(db: Database, pair: [number, number]): number[] {
  return (
    db
      .prepare(
        `SELECT id, attribute FROM statements WHERE subject_id IN (?, ?) AND attribute IS NOT NULL AND retracted_at IS NULL`,
      )
      .all(pair[0], pair[1]) as Array<{ id: number; attribute: string }>
  )
    .filter((r) => singleValuedAttribute(r.attribute))
    .map((r) => r.id);
}

function undoMergeAnswer(db: Database, id: number, answer: AnswerRow, actor: string): void {
  const undo = parse<{
    ledger: number;
    ranks: Array<{ id: number; rank: string }>;
    renamed: { from: string } | null;
    keep: number;
  }>(answer.result);
  if (!undo) throw new Error('merge answer has no undo record');
  if (undo.renamed)
    updateField(
      {
        table: 'entities',
        id: undo.keep,
        field: 'display_name',
        value: undo.renamed.from,
        reason: `撤销核对请求 #${id} 的合并`,
      },
      actor,
    );
  unmergeEntity({ mergeId: undo.ledger, reason: `撤销核对请求 #${id} 的合并` }, actor);
  for (const s of undo.ranks)
    setStatementRank(
      {
        id: s.id,
        rank: s.rank,
        basisStatementId: null,
        basisClarificationId: id,
        reason: `撤销核对请求 #${id} 的合并`,
      },
      actor,
    );
  setAnswer(db, answer.id, { state: 'undone', undone_at: nowIso() }, actor);
  reopenClarificationRequest(id, '用户撤销了这次合并', actor);
}

export function undoCheckAnswer(argv: string[], actor: string): { message: string } {
  const id = requirePositiveInteger('id', Number(argv[0]));
  const db = getWritableDb();
  if (argv[1]) return discardDraft(db, id, requirePositiveInteger('answer_id', Number(argv[1])), actor);
  return db
    .transaction(() => {
      requestRow(db, id);
      const answer = db
        .prepare(
          `SELECT * FROM clarification_answers WHERE request_id = ? AND state = 'applied' ORDER BY id DESC LIMIT 1`,
        )
        .get(id) as AnswerRow | undefined;
      if (!answer) throw new ChronicleInvalidInputError('CHECK_NOTHING_TO_UNDO');
      if (hasPlanInverses(db, answer.id)) {
        undoPlan(db, answer.id, id, actor);
        setAnswer(db, answer.id, { state: 'undone', undone_at: nowIso() }, actor);
        const status = (
          db.prepare('SELECT status FROM clarification_requests WHERE id = ?').get(id) as { status: string }
        ).status;
        if (answer.choice === AUTOFIX_CHOICE) closeAfterAutofixUndo(db, id, actor);
        else if (!OPEN.includes(status)) reopenClarificationRequest(id, '用户撤销了这次回答', actor);
      } else if (answer.choice === 'merge') undoMergeAnswer(db, id, answer, actor);
      else throw new ChronicleInvalidInputError('CHECK_NOTHING_TO_UNDO');
      return { message: JSON.stringify({ id, answerId: answer.id, state: 'undone' }) };
    })
    .immediate();
}

export const AUTOFIX_CHOICE = 'autofix';
export const AUTOFIX_UNDONE_NOTE = '用户撤销了系统自动修正';

function closeAfterAutofixUndo(db: Database, id: number, actor: string): void {
  const old = snapshotById(db, 'clarification_requests', id);
  db.prepare(
    `UPDATE clarification_requests SET status = 'dismissed', resolved_at = ?, resolution_note = ? WHERE id = ?`,
  ).run(nowIso(), AUTOFIX_UNDONE_NOTE, id);
  writeAudit(db, actor, {
    action: 'UPDATE',
    tableName: 'clarification_requests',
    rowId: String(id),
    reason: 'the user undid a system correction; the request is kept closed',
    oldValues: old,
    newValues: snapshotById(db, 'clarification_requests', id),
  });
}

export function reopenCheckIssue(argv: string[], actor: string): { message: string } {
  const id = requirePositiveInteger('id', Number(argv[0]));
  const db = getWritableDb();
  return db
    .transaction(() => {
      const row = requestRow(db, id);
      if (OPEN.includes(row.status)) throw new ChronicleInvalidInputError('CHECK_ALREADY_OPEN');
      const latest = db
        .prepare(`SELECT choice, state FROM clarification_answers WHERE request_id = ? ORDER BY id DESC LIMIT 1`)
        .get(id) as { choice: string; state: string } | undefined;
      if (!latest || latest.choice !== AUTOFIX_CHOICE || latest.state !== 'undone')
        throw new ChronicleInvalidInputError('CHECK_NOT_REOPENABLE');
      reopenClarificationRequest(id, '用户要求重新核对撤销过的系统自动修正', actor);
      return { message: JSON.stringify({ id, state: 'open' }) };
    })
    .immediate();
}

function discardDraft(db: Database, id: number, answerId: number, actor: string): { message: string } {
  return db
    .transaction(() => {
      const answer = db
        .prepare('SELECT * FROM clarification_answers WHERE id = ? AND request_id = ?')
        .get(answerId, id) as AnswerRow | undefined;
      if (!answer || answer.state !== 'preview') throw new ChronicleInvalidInputError('CHECK_DRAFT_NOT_READY');
      setAnswer(db, answerId, { state: 'discarded' }, actor);
      return { message: JSON.stringify({ id, answerId, state: 'discarded' }) };
    })
    .immediate();
}

export interface DraftLine {
  kind: 'retract' | 'add' | 'create';
  text: string;
}

export type GroupRole = 'subject' | 'object' | 'holder';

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
}

export function groupRoles(row: Pick<StatementRow, 'subject_id' | 'object_id' | 'holder_id'>, groupId: number) {
  const roles: GroupRole[] = [];
  if (row.subject_id === groupId) roles.push('subject');
  if (row.object_id === groupId) roles.push('object');
  if (row.holder_id === groupId) roles.push('holder');
  return roles;
}

export function isGroupMembership(row: Pick<StatementRow, 'attribute' | 'object_id'>, groupId: number): boolean {
  return row.attribute === 'member_of' && row.object_id === groupId;
}

const MAX_DRAFT_STATEMENTS = 10;
const MAX_GROUP_DRAFT_STATEMENTS = 60;

export const DRY_RUN: PlanRun['resolution'] = { status: 'resolved', note: '试写' };

export function planRun(
  db: Database,
  row: RequestRow,
  answerText: string,
  actor: string,
  resolution: PlanRun['resolution'],
): PlanRun {
  const named = new Set(requestStatementIds(db, row));
  const groupId = requestGroup(db, row);
  if (groupId !== null) for (const sid of namingStatementIds(db, groupId)) named.add(sid);
  const fragments = (parse<unknown[]>(row.source_fragment_ids) ?? [])
    .map(Number)
    .filter((n) => Number.isSafeInteger(n) && n > 0);
  const scope = requestScope(
    db,
    row.id,
    named,
    fragments,
    [],
    groupId === null ? MAX_DRAFT_STATEMENTS : MAX_GROUP_DRAFT_STATEMENTS,
  );
  const pair = requestPair(db, row);
  return {
    scope: pair ? { ...scope, statements: new Set([...scope.statements, ...pairFactStatements(db, pair)]) } : scope,
    answerText,
    resolution,
    actor,
  };
}

export function draftLines(lines: PlanLine[]): DraftLine[] {
  const out: DraftLine[] = [];
  for (const l of lines) {
    if (l.kind === 'retract' || l.kind === 'leave') out.push({ kind: 'retract', text: l.text });
    else if (l.kind === 'add' || l.kind === 'alias' || l.kind === 'join') out.push({ kind: 'add', text: l.text });
    else if (l.kind === 'create') out.push({ kind: 'create', text: l.text });
    else if (l.kind === 'rewrite') out.push({ kind: 'retract', text: l.text }, { kind: 'add', text: l.to ?? '' });
  }
  const order = ['retract', 'add', 'create'];
  return out.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}

export function applyCheckAnswerDraft(argv: string[], actor: string): { message: string } {
  const id = requirePositiveInteger('id', Number(argv[0]));
  const answerId = requirePositiveInteger('answer_id', Number(argv[1]));
  const db = getWritableDb();
  return db
    .transaction(() => {
      const answer = db
        .prepare('SELECT * FROM clarification_answers WHERE id = ? AND request_id = ?')
        .get(answerId, id) as AnswerRow | undefined;
      if (!answer) throw new ChronicleInvalidInputError(`answer ${answerId} not found`);
      if (answer.state === 'applied') return { message: JSON.stringify({ id, answerId, state: 'applied' }) };
      if (answer.state !== 'preview') throw new ChronicleInvalidInputError('CHECK_DRAFT_NOT_READY');
      const row = requestRow(db, id);
      if (!OPEN.includes(row.status)) throw new ChronicleInvalidInputError('CHECK_ALREADY_HANDLED');
      const later = db
        .prepare(`SELECT 1 FROM clarification_answers WHERE request_id = ? AND id > ? AND state = 'preview'`)
        .get(id, answerId);
      if (later) throw new ChronicleInvalidInputError('CHECK_DRAFT_REPLACED');
      const stored = parse<{ text: string; steps?: unknown; basis?: string; label?: string }>(answer.plan);
      if (!stored || stored.steps === undefined) throw new ChronicleInvalidInputError('CHECK_DRAFT_NOT_READY');
      const steps = parsePlanSteps(stored.steps);
      if (stored.basis && planBasis(db, steps, answerRevision(db, id)) !== stored.basis)
        throw new ChronicleInvalidInputError('CHECK_CONTENT_CHANGED');
      const result = executePlan(
        db,
        steps,
        planRun(db, row, stored.text, actor, {
          status: 'resolved',
          note: stored.label ? `用户选了「${stored.label}」，确认按改动清单写入` : `用户确认按回答修改：${stored.text}`,
        }),
      );
      const lines = draftLines(result.lines);
      setAnswer(
        db,
        answerId,
        { state: 'applied', applied_at: nowIso(), result: JSON.stringify({ lines, written: result.written }) },
        actor,
      );
      recordPlanInverses(db, answerId, result.done);
      recordUserFact(db, id, 'answered');
      return { message: JSON.stringify({ id, answerId, state: 'applied' }) };
    })
    .immediate();
}

export function applySystemFix(
  db: Database,
  requestId: number,
  suspectId: number,
  steps: PlanStep[],
  note: string,
  actor: string,
): { answerId: number; lines: DraftLine[] } {
  const row = requestRow(db, requestId);
  const result = executePlan(db, steps, planRun(db, row, '', actor, { status: 'resolved', note }));
  const lines = draftLines(result.lines);
  const at = nowIso();
  const answerId = Number(
    db
      .prepare(
        `INSERT INTO clarification_answers (request_id, choice, input, plan, state, operation_id, actor, created_at, applied_at)
         VALUES (?, ?, ?, ?, 'applied', ?, ?, ?, ?)`,
      )
      .run(
        requestId,
        AUTOFIX_CHOICE,
        JSON.stringify({ suspect: suspectId }),
        JSON.stringify({ text: note, steps }),
        `autofix:${suspectId}`,
        actor,
        at,
        at,
      ).lastInsertRowid,
  );
  setAnswer(db, answerId, { result: JSON.stringify({ lines, written: result.written }) }, actor);
  recordPlanInverses(db, answerId, result.done);
  return { answerId, lines };
}

export function requestAnswers(db: Database, id: number) {
  try {
    return (
      db
        .prepare(
          `SELECT id, choice, input, plan, state, error, result, created_at, applied_at, undone_at
             FROM clarification_answers WHERE request_id = ? ORDER BY id DESC LIMIT 10`,
        )
        .all(id) as Array<Record<string, string | number | null>>
    ).map((a) => ({
      id: Number(a.id),
      choice: String(a.choice),
      input: parse<unknown>(a.input as string | null),
      plan: parse<unknown>(a.plan as string | null),
      state: String(a.state),
      error: (a.error as string | null) ?? null,
      result: parse<unknown>(a.result as string | null),
      createdAt: String(a.created_at),
      appliedAt: (a.applied_at as string | null) ?? null,
      undoneAt: (a.undone_at as string | null) ?? null,
    }));
  } catch {
    return [];
  }
}

export const CHECK_ANSWER_OPS = {
  'answer-check-issue': answerCheckIssue,
  'apply-check-answer-draft': applyCheckAnswerDraft,
  'undo-check-answer': undoCheckAnswer,
  'reopen-check-issue': reopenCheckIssue,
};
