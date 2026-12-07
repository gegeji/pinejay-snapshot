import type { Database } from 'better-sqlite3';

import type {
  ChronicleCheckMergeTable,
  ChronicleCheckPlanLine,
  ChronicleCheckPlanStep,
  ChronicleCheckView,
  ChronicleCheckViewBlock,
  ChronicleCheckViewEntity,
  ChronicleCheckViewEntityType,
  ChronicleCheckViewOption,
  ChronicleCheckViewStatus,
} from '../../../shared/contracts/shared/chronicle-wire.js';
import {
  answerRevision,
  groupRoles,
  isGroupMembership,
  liveStatementTotal,
  namingStatementIds,
  pairFacts,
  planRun,
  requestGroup,
  requestPair,
  requestStatement,
  verifyReadings,
  type RequestRow,
} from './check-answers.js';
import { checkPlan, parsePlanSteps, type PlanStep } from './check-plan.js';
import { checkView } from './check-views.js';
import { categoryOf } from './clarification-list.js';
import { ChronicleInvalidInputError } from './helpers.js';
import { ATTRIBUTE_BY_KEY, USER_ENTITY_ID } from './statements.js';

export const UNSURE_ASK_AGAIN_DAYS = 14;
export const UNSURE_LIMIT = 3;
const MAX_ROW_CANDIDATES = 8;

const singleValued = (attribute: string) => ATTRIBUTE_BY_KEY.get(attribute)?.singleValued === true;

interface TemplateOption {
  id: string;
  copy: string;
  label: string;
  consequence: string;
  params?: Record<string, string>;
  steps?: PlanStep[];
  opens?: string;
  draft?: string;
  merge?: ChronicleCheckMergeTable;
}

const nameOf = (db: Database, id: number) =>
  (db.prepare('SELECT display_name FROM entities WHERE id = ?').get(id) as { display_name: string } | undefined)
    ?.display_name ?? String(id);
const contentOf = (db: Database, id: number) =>
  (db.prepare('SELECT content FROM statements WHERE id = ?').get(id) as { content: string } | undefined)?.content ?? '';

function describe(db: Database, steps: PlanStep[]): ChronicleCheckPlanLine[] {
  return steps.map((s, step): ChronicleCheckPlanLine => {
    switch (s.op) {
      case 'confirm':
        return { kind: 'confirm', text: contentOf(db, s.statement), step };
      case 'retract':
        return { kind: 'retract', text: contentOf(db, s.statement), step };
      case 'close':
        return { kind: 'close', text: s.how, step };
      case 'different':
        return { kind: 'different', text: nameOf(db, s.a), to: nameOf(db, s.b), step };
      case 'merge':
        return {
          kind: 'merge',
          text: nameOf(db, s.gone),
          to: s.name === 'gone' ? nameOf(db, s.gone) : nameOf(db, s.keep),
          step,
        };
      case 'rank':
        return { kind: 'rank', text: contentOf(db, s.statement), to: s.rank, step };
      default:
        throw new Error(`a template plan has no ${s.op} step`);
    }
  });
}

function option(db: Database, row: RequestRow, o: TemplateOption): ChronicleCheckViewOption & { lines: unknown } {
  let lines = null;
  let error: string | null = null;
  if (o.steps) {
    try {
      checkPlan(db, o.steps, planRun(db, row, '', 'host-check-template', null).scope);
      lines = describe(db, o.steps);
    } catch (err) {
      error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    }
  } else if (!o.opens && o.draft === undefined) error = 'CHECK_OPTION_NEEDS_INPUT';
  return {
    id: o.id,
    label: o.label,
    consequence: o.consequence,
    copy: o.copy,
    params: o.params ?? {},
    basis: null,
    steps: o.steps ? (o.steps as unknown as ChronicleCheckPlanStep[]) : null,
    opens: o.opens ?? null,
    draft: o.draft ?? null,
    merge: o.merge ?? null,
    confirmable: o.steps !== undefined && error === null,
    error,
    lines,
  };
}

function entityOf(db: Database, id: number): ChronicleCheckViewEntity | null {
  const e = db.prepare('SELECT id, type, display_name FROM entities WHERE id = ? AND merged_into IS NULL').get(id) as
    { id: number; type: string; display_name: string } | undefined;
  return e ? { id: e.id, name: e.display_name, type: e.type as ChronicleCheckViewEntityType } : null;
}

export function unsureCount(db: Database, requestId: number): number {
  return (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM clarification_answers
          WHERE request_id = ? AND state = 'applied'
            AND (choice = 'unsure' OR (json_valid(input) AND json_extract(input, '$.option') = 'unsure'
                 AND json_extract(input, '$.source') = 'template'))`,
      )
      .get(requestId) as { n: number }
  ).n;
}

export function mergeSteps(
  db: Database,
  pair: [number, number],
  keep: number,
  picks: Record<string, number>,
): PlanStep[] {
  if (!pair.includes(keep)) throw new ChronicleInvalidInputError('CHECK_NO_PAIR');
  const gone = pair[0] === keep ? pair[1] : pair[0];
  const steps: unknown[] = [{ op: 'merge', keep, gone, ...(picks.name === gone ? { name: 'gone' } : {}) }];
  for (const f of pairFacts(db, pair, singleValued).filter((x) => x.conflict)) {
    const pick = picks[f.attribute] ?? keep;
    if (!pair.includes(pick)) throw new ChronicleInvalidInputError('CHECK_BAD_PICK');
    const loser = pick === pair[0] ? pair[1] : pair[0];
    for (const s of db
      .prepare(
        `SELECT id FROM statements WHERE subject_id = ? AND attribute = ? AND retracted_at IS NULL
            AND COALESCE(rank, 'normal') != 'deprecated' ORDER BY id`,
      )
      .all(loser, f.attribute) as Array<{ id: number }>)
      steps.push({ op: 'rank', statement: s.id, rank: 'deprecated' });
  }
  return parsePlanSteps(steps);
}

function mergeTable(db: Database, pair: [number, number]): ChronicleCheckMergeTable {
  const entities = pair.map((id) => {
    const e = db.prepare('SELECT id, display_name FROM entities WHERE id = ?').get(id) as {
      id: number;
      display_name: string;
    };
    return { id: e.id, name: e.display_name, statements: liveStatementTotal(db, id) };
  });
  const keep = entities[0]!.statements >= entities[1]!.statements ? entities[0]!.id : entities[1]!.id;
  const facts = pairFacts(db, pair, singleValued).map((f) => ({
    ...f,
    label: ATTRIBUTE_BY_KEY.get(f.attribute)?.label ?? f.attribute,
  }));
  return { keep, entities, facts };
}

function writeBlock(): ChronicleCheckViewBlock {
  return { kind: 'followup', id: 'write', question: '写下你知道的', why: null, answers: [], copy: 'write' };
}

function statementTemplate(db: Database, statement: { id: number; content: string }) {
  const s = db.prepare('SELECT fragment_id, excerpt FROM statements WHERE id = ?').get(statement.id) as {
    fragment_id: number;
    excerpt: string;
  };
  const readings = verifyReadings(db, statement.id).filter((r) => r.trim() !== statement.content.trim());
  const options: TemplateOption[] = [
    {
      id: 'confirm',
      copy: 'confirm',
      label: '确认这条陈述',
      consequence: '保留这条，标为你已确认',
      steps: parsePlanSteps([{ op: 'confirm', statement: statement.id }]),
    },
    {
      id: 'retract',
      copy: 'retract',
      label: '不是，撤回这条',
      consequence: '撤回这条陈述，可以撤销',
      steps: parsePlanSteps([{ op: 'retract', statement: statement.id }]),
    },
    ...readings.map((text, i) => ({
      id: `r${i}`,
      copy: 'reading',
      label: text,
      consequence: '选这个会请核对助手按这种说法改计划，看过再确认',
      params: { text },
      draft: text,
    })),
    {
      id: 'write',
      copy: 'write',
      label: '都不对，我来写',
      consequence: '写下正确的说法，核对助手按你说的改计划',
      opens: 'write',
    },
    {
      id: 'unsure',
      copy: 'unsure',
      label: '我也不清楚',
      consequence: '保留原样，标为证据不足，不再问',
      steps: parsePlanSteps([{ op: 'close', how: 'unknown' }]),
    },
  ];
  return {
    question: { copy: 'statement', text: '这条陈述对吗？', objectTitle: statement.content },
    options,
    extra: [
      writeBlock(),
      ...(s.excerpt?.trim()
        ? [{ kind: 'quote', fragmentId: s.fragment_id, excerpt: s.excerpt, highlights: [] } as ChronicleCheckViewBlock]
        : []),
    ],
    recommended: null as string | null,
  };
}

function pairTemplate(db: Database, row: RequestRow, pair: [number, number]) {
  const table = mergeTable(db, pair);
  const [a, b] = table.entities;
  const keepName = table.entities.find((e) => e.id === table.keep)!.name;
  const strikes = unsureCount(db, row.id) + 1;
  const last = strikes >= UNSURE_LIMIT;
  const options: TemplateOption[] = [
    {
      id: 'merge',
      copy: 'merge',
      label: '是同一个人，合并',
      consequence: `合并成「${keepName}」，两份档案的陈述都归到一起`,
      params: { name: keepName },
      steps: mergeSteps(db, pair, table.keep, {}),
      merge: table,
    },
    {
      id: 'notsame',
      copy: 'different',
      label: '不是同一个人',
      consequence: '两份档案都保留，以后不再问这一对',
      steps: parsePlanSteps([{ op: 'different', a: pair[0], b: pair[1] }]),
    },
    {
      id: 'unsure',
      copy: last ? 'unsureLast' : 'mergeUnsure',
      label: last ? '我也不清楚，标为存疑' : '我也不清楚',
      consequence: last
        ? `已问过 ${strikes - 1} 次，标为存疑，不再问`
        : `保留两份档案，${UNSURE_ASK_AGAIN_DAYS} 天后再问`,
      params: { n: String(strikes - 1), days: String(UNSURE_ASK_AGAIN_DAYS) },
      steps: parsePlanSteps([
        last ? { op: 'close', how: 'unknown' } : { op: 'close', how: 'ask_later', days: UNSURE_ASK_AGAIN_DAYS },
      ]),
    },
  ];
  return {
    question: { copy: 'merge', text: '这两份档案是同一个人吗？', objectTitle: `${a!.name}\u3000${b!.name}` },
    options,
    extra: [] as ChronicleCheckViewBlock[],
    recommended: null as string | null,
  };
}

function relatedIds(raw: string | null): number[] {
  try {
    const ids: unknown = JSON.parse(raw ?? '[]');
    return Array.isArray(ids) ? ids.map(Number) : [];
  } catch {
    return [];
  }
}

function groupCandidates(db: Database, row: RequestRow, groupId: number): ChronicleCheckViewEntity[] {
  const members = (
    db
      .prepare(
        `SELECT DISTINCT subject_id AS id FROM statements
          WHERE object_id = ? AND attribute = 'member_of' AND retracted_at IS NULL ORDER BY id`,
      )
      .all(groupId) as Array<{ id: number }>
  ).map((r) => r.id);
  const related = relatedIds(row.related_entity_ids);
  const out: ChronicleCheckViewEntity[] = [];
  for (const id of [...members, ...related]) {
    if (id === groupId || id === USER_ENTITY_ID || out.some((e) => e.id === id)) continue;
    const e = entityOf(db, id);
    if (e && (e.type === 'person' || e.type === 'group')) out.push(e);
    if (out.length >= MAX_ROW_CANDIDATES) break;
  }
  return out;
}

function groupTemplate(db: Database, row: RequestRow, groupId: number) {
  const group = entityOf(db, groupId)!;
  const statements = namingStatementIds(db, groupId).map(
    (sid) =>
      db
        .prepare('SELECT id, content, subject_id, object_id, holder_id, attribute FROM statements WHERE id = ?')
        .get(sid) as {
        id: number;
        content: string;
        subject_id: number;
        object_id: number | null;
        holder_id: number | null;
        attribute: string | null;
      },
  );
  const candidates = groupCandidates(db, row, groupId);
  const rows = statements
    .filter((s) => !isGroupMembership(s, groupId))
    .map((s) => ({
      statementId: s.id,
      content: s.content,
      current: group,
      candidates,
      suggested: null,
      allow: groupRoles(s, groupId).every((r) => r === 'holder')
        ? (['unknown', 'retract'] as Array<'unknown' | 'retract'>)
        : (['retract'] as Array<'unknown' | 'retract'>),
    }));
  const memberships = statements.filter((s) => isGroupMembership(s, groupId)).map((s) => s.id);
  const options: TemplateOption[] = [];
  if (rows.length > 0)
    options.push({
      id: 'rows',
      copy: 'rows',
      label: '逐条定',
      consequence: `列出 ${rows.length} 条，每条选记在谁名下`,
      params: { n: String(rows.length) },
      opens: 'rows',
    });
  options.push(
    {
      id: 'write',
      copy: 'groupWrite',
      label: '我来写',
      consequence: '写下正确的说法，核对助手按你说的改计划',
      opens: 'write',
    },
    {
      id: 'unsure',
      copy: 'groupUnsure',
      label: '我也不清楚',
      consequence: '保留原样，标为证据不足，不再问',
      steps: parsePlanSteps([{ op: 'close', how: 'unknown' }]),
    },
  );
  const extra: ChronicleCheckViewBlock[] = [];
  if (rows.length > 0)
    extra.push({
      kind: 'per-statement',
      id: 'rows',
      role: 'any',
      rows,
      ...(memberships.length ? { retract: memberships } : {}),
    });
  extra.push(writeBlock());
  return {
    question: { copy: 'group', text: `「${group.name}」说的话和做的事，记在谁名下？`, objectTitle: group.name },
    options,
    extra,
    recommended: rows.length > 0 ? 'rows' : null,
  };
}

function otherTemplate(row: RequestRow) {
  const options: TemplateOption[] = [
    {
      id: 'write',
      copy: 'add',
      label: '补充一句',
      consequence: '写下你知道的，核对助手按你说的改计划',
      opens: 'write',
    },
    {
      id: 'unsure',
      copy: 'unsure',
      label: '我也不清楚',
      consequence: '保留原样，标为证据不足，不再问',
      steps: parsePlanSteps([{ op: 'close', how: 'unknown' }]),
    },
  ];
  return {
    question: { copy: 'other', text: row.question.trim(), objectTitle: row.question.trim().slice(0, 120) },
    options,
    extra: [writeBlock()],
    recommended: null as string | null,
  };
}

export function templateView(
  db: Database,
  row: RequestRow,
  fallback: ChronicleCheckViewStatus | 'none',
): ChronicleCheckView {
  const pair = requestPair(db, row);
  const statement = pair ? null : requestStatement(db, row);
  const groupId = pair || statement ? null : requestGroup(db, row);
  const t = pair
    ? pairTemplate(db, row, pair)
    : statement
      ? statementTemplate(db, statement)
      : groupId !== null
        ? groupTemplate(db, row, groupId)
        : otherTemplate(row);
  const built = t.options.map((o) => option(db, row, o));
  const changeLists: ChronicleCheckViewBlock[] = built.flatMap((o) =>
    Array.isArray(o.lines) ? [{ kind: 'change-list' as const, option: o.id, lines: o.lines }] : [],
  );
  const options = built.map(({ lines: _lines, ...o }) => o);
  const blocks: ChronicleCheckViewBlock[] = [
    { kind: 'question', text: t.question.text, objectTitle: t.question.objectTitle, copy: t.question.copy },
    { kind: 'choice', id: 'main', multiple: false, recommended: t.recommended, options },
    ...t.extra,
    ...changeLists,
  ];
  return {
    requestId: row.id,
    source: 'template',
    fallback,
    status: 'ready',
    category: categoryOf(db, row),
    customLabel: null,
    customReason: null,
    objectTitle: t.question.objectTitle,
    tendency: null,
    blocks,
    dropped: [],
    error: null,
    model: null,
    generatedAt: null,
    basis: null,
  };
}

export function effectiveView(db: Database, row: RequestRow): ChronicleCheckView {
  const generated = checkView(db, row.id);
  if (generated && generated.status === 'ready') return generated;
  const template = templateView(db, row, generated?.status ?? 'none');
  return generated?.status === 'stale' ? { ...template, error: generated.error } : template;
}

function askedAs(source: ChronicleCheckView['source'], q: { text: string; objectTitle: string }): string {
  return source === 'template' && q.objectTitle && !q.text.includes(q.objectTitle)
    ? `「${q.objectTitle}」${q.text}`
    : q.text;
}

export interface InlineAnswers {
  source: ChronicleCheckView['source'];
  revision: string;
  yes: string;
  no: string;
  unsure: string | null;
  question: string | null;
}

type InlineKind = { kind: 'yes' | 'no'; about: string } | { kind: 'unsure' };

const idsKey = (ids: unknown[]) => [...new Set(ids.map(Number))].sort((a, b) => a - b).join(',');

function inlineKind(o: ChronicleCheckViewOption): InlineKind | null {
  if (!o.confirmable || !o.steps?.length || o.opens || o.draft) return null;
  const steps = o.steps;
  if (steps.every((s) => s.op === 'close')) return { kind: 'unsure' };
  if (steps.every((s) => s.op === 'confirm'))
    return { kind: 'yes', about: `s:${idsKey(steps.map((s) => s.statement))}` };
  if (steps.every((s) => s.op === 'retract'))
    return { kind: 'no', about: `s:${idsKey(steps.map((s) => s.statement))}` };
  const [first, ...rest] = steps;
  if (first!.op === 'merge' && rest.every((s) => s.op === 'rank' && s.rank === 'deprecated'))
    return { kind: 'yes', about: `p:${idsKey([first!.keep, first!.gone])}` };
  if (first!.op === 'different' && rest.length === 0) return { kind: 'no', about: `p:${idsKey([first!.a, first!.b])}` };
  return null;
}

export function inlineAnswers(db: Database, row: RequestRow): InlineAnswers | null {
  const generated = checkView(db, row.id);
  if (generated?.status === 'stale') return null;
  const view = generated?.status === 'ready' ? generated : templateView(db, row, generated?.status ?? 'none');
  const choice = view.blocks.find((b) => b.kind === 'choice');
  if (choice?.kind !== 'choice' || choice.multiple) return null;
  const read = choice.options.map((o) => ({ id: o.id, as: inlineKind(o) }));
  const of = (kind: InlineKind['kind']) => read.filter((r) => r.as?.kind === kind);
  const [yes, no, unsure] = [of('yes'), of('no'), of('unsure')];
  if (yes.length !== 1 || no.length !== 1 || unsure.length > 1) return null;
  const about = (r: (typeof read)[number]) => (r.as && 'about' in r.as ? r.as.about : null);
  if (about(yes[0]!) !== about(no[0]!)) return null;
  const revision = answerRevision(db, row.id);
  if (!revision) return null;
  const question = view.blocks.find((b) => b.kind === 'question');
  return {
    source: view.source,
    revision,
    yes: yes[0]!.id,
    no: no[0]!.id,
    unsure: unsure[0]?.id ?? null,
    question: question?.kind === 'question' ? askedAs(view.source, question) : null,
  };
}

export function viewForChoice(db: Database, row: RequestRow, source: string): ChronicleCheckView {
  if (source === 'template') return templateView(db, row, 'none');
  const generated = checkView(db, row.id);
  if (!generated) throw new ChronicleInvalidInputError('CHECK_NO_VIEW');
  if (generated.status === 'stale') throw new ChronicleInvalidInputError('CHECK_VIEW_STALE');
  if (generated.status !== 'ready') throw new ChronicleInvalidInputError('CHECK_NO_VIEW');
  return generated;
}
