import type { Database } from 'better-sqlite3';

import {
  CHRONICLE_CHECK_VIEW_BLOCK_KINDS,
  CHRONICLE_CLARIFICATION_CATEGORIES,
} from '../../../shared/contracts/shared/chronicle-wire.js';
import { namingStatementIds, requestGroup, requestRow, requestStatementIds, type RequestRow } from './check-answers.js';
import { ALIAS_ATTRIBUTES, CREATABLE_TYPES } from './check-plan.js';
import { categoryRules } from './check-views.js';
import { USER_ENTITY_ID } from './statements.js';
import { todayLocalDate } from './helpers.js';
import { kinshipTo } from './views.js';

const PLAN_OPS = [
  'confirm',
  'retract',
  'add',
  'rewrite',
  'rank',
  'create',
  'member',
  'merge',
  'different',
  'alias',
  'occurrence',
  'close',
] as const;
const MAX_STATEMENTS = 200;
const MAX_PROFILES = 40;

interface StatementLine {
  id: number;
  fragment_id: number;
  subject_id: number;
  object_id: number | null;
  holder_id: number | null;
  attribute: string | null;
  value: string | null;
  kind: string;
  time_text: string | null;
  rank: string | null;
  content: string;
  excerpt: string;
}

function ids(raw: string | null): number[] {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? [...new Set(parsed.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))]
      : [];
  } catch {
    return [];
  }
}

function statementLines(db: Database, where: string, args: unknown[]): StatementLine[] {
  return db
    .prepare(
      `SELECT id, fragment_id, subject_id, object_id, holder_id, attribute, value, kind, time_text, rank, content, excerpt
         FROM statements WHERE retracted_at IS NULL AND ${where} ORDER BY id LIMIT ${MAX_STATEMENTS}`,
    )
    .all(...args) as StatementLine[];
}

function nameOf(db: Database, id: number | null): string {
  if (id === null) return '不明';
  const e = db.prepare('SELECT display_name FROM entities WHERE id = ?').get(id) as
    { display_name: string } | undefined;
  return `${e?.display_name ?? '?'}#${id}`;
}

function statementText(db: Database, s: StatementLine): string {
  const parts = [
    `#${s.id} 片段 #${s.fragment_id}`,
    `主体 ${nameOf(db, s.subject_id)}`,
    `持有人 ${nameOf(db, s.holder_id)}`,
    ...(s.object_id !== null ? [`宾语 ${nameOf(db, s.object_id)}`] : []),
    ...(s.attribute ? [`属性 ${s.attribute}${s.value ? `=${s.value}` : ''}`] : []),
    `种类 ${s.kind}`,
    ...(s.time_text ? [`时间 ${s.time_text}`] : []),
    ...(s.rank && s.rank !== 'normal' ? [`等级 ${s.rank}`] : []),
    `内容：${s.content}`,
    `摘录：「${s.excerpt}」`,
  ];
  return `- ${parts.join('｜')}`;
}

function kinLine(db: Database, id: number, type: string): string[] {
  if (type !== 'person' || id === USER_ENTITY_ID) return [];
  const kin = kinshipTo(id, todayLocalDate(), db);
  if (!kin) return [];
  const path = kin.path.map((p) => `${p.step}${p.name}#${p.entity_id}`).join('→');
  return [`与用户：${kin.term ? `${kin.term}（${path}）` : path}`];
}

export function profileText(db: Database, id: number): string | null {
  const e = db.prepare('SELECT id, type, display_name, aliases, merged_into FROM entities WHERE id = ?').get(id) as
    { id: number; type: string; display_name: string; aliases: string | null; merged_into: number | null } | undefined;
  if (!e) return null;
  if (e.merged_into !== null) return `- #${e.id} ${e.display_name}：已并入 #${e.merged_into}，不能引用`;
  const names = (
    db.prepare('SELECT DISTINCT name FROM entity_names WHERE entity_id = ? ORDER BY name LIMIT 12').all(id) as Array<{
      name: string;
    }>
  ).map((n) => n.name);
  const aliases = e.aliases ?? '';
  const summary = (
    db.prepare('SELECT summary FROM entity_summaries WHERE entity_id = ?').get(id) as { summary: string } | undefined
  )?.summary;
  const members = (
    db
      .prepare(
        `SELECT DISTINCT s.subject_id AS id FROM statements s
          WHERE s.object_id = ? AND s.attribute = 'member_of' AND s.retracted_at IS NULL LIMIT 12`,
      )
      .all(id) as Array<{ id: number }>
  ).map((m) => nameOf(db, m.id));
  const memberOf = (
    db
      .prepare(
        `SELECT DISTINCT s.object_id AS id FROM statements s
          WHERE s.subject_id = ? AND s.attribute = 'member_of' AND s.retracted_at IS NULL AND s.object_id IS NOT NULL LIMIT 12`,
      )
      .all(id) as Array<{ id: number }>
  ).map((m) => nameOf(db, m.id));
  const count = (
    db
      .prepare(
        'SELECT COUNT(*) AS n FROM statements WHERE retracted_at IS NULL AND ? IN (subject_id, object_id, holder_id)',
      )
      .get(id) as { n: number }
  ).n;
  const parts = [
    `- #${e.id} ${e.display_name}（${e.type}）`,
    ...(aliases ? [`别名 ${aliases}`] : []),
    ...(names.length ? [`叫法 ${names.join('、')}`] : []),
    ...kinLine(db, e.id, e.type),
    ...(members.length ? [`成员 ${members.join('、')}`] : []),
    ...(memberOf.length ? [`属于 ${memberOf.join('、')}`] : []),
    `有效陈述 ${count} 条`,
    ...(summary ? [`摘要：${summary.replace(/\s+/g, ' ').slice(0, 400)}`] : []),
  ];
  return parts.join('｜');
}

export function checkViewContext(db: Database, requestId: number): string {
  const row = requestRow(db, requestId);
  const full = db.prepare('SELECT asked_count FROM clarification_requests WHERE id = ?').get(requestId) as {
    asked_count: number | null;
  };
  return requestContextText(
    db,
    row,
    `## 请求 #${row.id}（${row.request_type}，${row.status}，已问 ${Number(full.asked_count) || 0} 次）`,
  );
}

export function requestContextText(db: Database, row: RequestRow, heading: string): string {
  const named = new Set(requestStatementIds(db, row));
  const groupId = requestGroup(db, row);
  if (groupId !== null) for (const sid of namingStatementIds(db, groupId)) named.add(sid);
  const namedRows = named.size
    ? statementLines(db, `id IN (SELECT value FROM json_each(?))`, [JSON.stringify([...named])])
    : [];
  const fragments = new Set([...ids(row.source_fragment_ids), ...namedRows.map((s) => s.fragment_id)]);
  const sameFragment = fragments.size
    ? statementLines(db, `fragment_id IN (SELECT value FROM json_each(?))`, [JSON.stringify([...fragments])]).filter(
        (s) => !named.has(s.id),
      )
    : [];
  const profiles = new Set<number>(ids(row.related_entity_ids));
  if (groupId !== null) profiles.add(groupId);
  for (const s of [...namedRows, ...sameFragment])
    for (const e of [s.subject_id, s.object_id, s.holder_id]) if (e !== null && e !== USER_ENTITY_ID) profiles.add(e);
  const out: string[] = [heading, `问题：${row.question}`, `上下文：${row.context ?? '{}'}`];
  if (row.resolution_note) out.push(`此前的处理记录：${row.resolution_note}`);
  out.push('', '### 来源片段原文');
  for (const fid of fragments) {
    const f = db.prepare('SELECT id, raw_text, conversation_date FROM fragments WHERE id = ?').get(fid) as
      { id: number; raw_text: string; conversation_date: string | null } | undefined;
    if (f) out.push(`#### 片段 #${f.id}（${f.conversation_date ?? '日期不明'}）`, f.raw_text, '');
  }
  out.push('### 请求点名的陈述', ...(namedRows.length ? namedRows.map((s) => statementText(db, s)) : ['（无）']), '');
  out.push(
    '### 同片段的其他陈述',
    ...(sameFragment.length ? sameFragment.map((s) => statementText(db, s)) : ['（无）']),
    '',
  );
  out.push(
    '### 相关档案',
    ...[...profiles]
      .slice(0, MAX_PROFILES)
      .map((id) => profileText(db, id))
      .filter((t): t is string => t !== null),
  );
  return out.join('\n');
}

export const NEIGHBOURS_BEFORE = 2;
export const NEIGHBOURS_AFTER = 1;
const NEIGHBOUR_WINDOW_MS = 6 * 60 * 60_000;
const NEIGHBOUR_CHARS = 1500;
const RELATED_MAX = 30;
const OCCURRENCES = `SELECT n.occurrence_id FROM statements n
  WHERE n.id IN (SELECT value FROM json_each($named)) AND n.occurrence_id IS NOT NULL
  UNION SELECT o.id FROM statements n JOIN entities o ON o.id IN (n.subject_id, n.object_id)
  WHERE n.id IN (SELECT value FROM json_each($named)) AND o.type = 'occurrence'`;

interface FragmentRow {
  id: number;
  raw_text: string;
  conversation_date: string | null;
  created_at: string | null;
}

export interface NeighbourFragment {
  id: number;
  conversation_date: string | null;
  position: 'before' | 'after';
  text: string;
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * Two fragments belong to one conversation when their conversation dates are at most a day apart (a talk can run
 * past midnight) and they were recorded within the window. Recording time alone is not enough: a batch import
 * records fragments from different years together.
 */
function sameConversation(a: FragmentRow, b: FragmentRow): boolean {
  const ad = a.conversation_date ? Date.parse(a.conversation_date) : NaN;
  const bd = b.conversation_date ? Date.parse(b.conversation_date) : NaN;
  if (Number.isFinite(ad) && Number.isFinite(bd) && Math.abs(ad - bd) > DAY_MS) return false;
  const at = a.created_at ? Date.parse(a.created_at) : NaN;
  const bt = b.created_at ? Date.parse(b.created_at) : NaN;
  if (Number.isFinite(at) && Number.isFinite(bt)) return Math.abs(at - bt) <= NEIGHBOUR_WINDOW_MS;
  return Number.isFinite(ad) && Number.isFinite(bd);
}

/** Fragments said just before and after the given ones in the same conversation, cut to their nearest part. */
export function neighbourFragments(db: Database, fragmentIds: readonly number[]): NeighbourFragment[] {
  const own = new Set(fragmentIds);
  const out = new Map<number, NeighbourFragment>();
  const cols = 'id, raw_text, conversation_date, created_at';
  for (const fid of own) {
    const f = db.prepare(`SELECT ${cols} FROM fragments WHERE id = ?`).get(fid) as FragmentRow | undefined;
    if (!f) continue;
    const before = db
      .prepare(`SELECT ${cols} FROM fragments WHERE id < ? ORDER BY id DESC LIMIT ${NEIGHBOURS_BEFORE}`)
      .all(fid) as FragmentRow[];
    const after = db
      .prepare(`SELECT ${cols} FROM fragments WHERE id > ? ORDER BY id LIMIT ${NEIGHBOURS_AFTER}`)
      .all(fid) as FragmentRow[];
    for (const [rows, position] of [
      [before, 'before'],
      [after, 'after'],
    ] as const)
      for (const n of rows) {
        if (own.has(n.id) || out.has(n.id) || !sameConversation(f, n)) continue;
        const text = position === 'before' ? n.raw_text.slice(-NEIGHBOUR_CHARS) : n.raw_text.slice(0, NEIGHBOUR_CHARS);
        out.set(n.id, { id: n.id, conversation_date: n.conversation_date, position, text });
      }
  }
  return [...out.values()].sort((a, b) => a.id - b.id);
}

/**
 * Live statements that settle what a pronoun, a back-reference or a missing date in the checked statements points
 * to: those linked to them, those about the same occurrence, and those drawn from the neighbouring fragments.
 */
export function relatedStatements(
  db: Database,
  statementIds: readonly number[],
  fragmentIds: readonly number[],
  neighbourIds: readonly number[],
): StatementLine[] {
  const named = JSON.stringify([...new Set(statementIds)]);
  const shown = JSON.stringify([...new Set(fragmentIds)]);
  return statementLines(
    db,
    `fragment_id NOT IN (SELECT value FROM json_each($shown))
     AND id NOT IN (SELECT value FROM json_each($named))
     AND id IN (
       SELECT to_id FROM statement_links WHERE from_id IN (SELECT value FROM json_each($named))
       UNION SELECT from_id FROM statement_links WHERE to_id IN (SELECT value FROM json_each($named))
       UNION SELECT r.id FROM statements r WHERE r.subject_id IN (${OCCURRENCES})
       UNION SELECT r.id FROM statements r WHERE r.object_id IN (${OCCURRENCES})
       UNION SELECT r.id FROM statements r WHERE r.occurrence_id IN (${OCCURRENCES})
       UNION SELECT r.id FROM statements r WHERE r.fragment_id IN (SELECT value FROM json_each($near)))`,
    [{ named, shown, near: JSON.stringify([...new Set(neighbourIds)]) }],
  ).slice(0, RELATED_MAX);
}

export function relatedStatementText(db: Database, rows: readonly StatementLine[]): string[] {
  return rows.map((s) => statementText(db, s));
}

/** The neighbouring fragments and related statements as a section appended to a check's material. */
export function surroundingsText(
  db: Database,
  fragmentIds: readonly number[],
  statementIds: readonly number[],
): string {
  const near = neighbourFragments(db, fragmentIds);
  const related = relatedStatements(
    db,
    statementIds,
    fragmentIds,
    near.map((n) => n.id),
  );
  const out = ['### 前后片段（同一段对话里紧挨着的原话，用来确定代词、回指和日期）'];
  if (near.length === 0) out.push('（无）');
  for (const n of near)
    out.push(
      `#### 片段 #${n.id}（${n.conversation_date ?? '日期不明'}，${n.position === 'before' ? '前文' : '后文'}）`,
      n.text,
      '',
    );
  out.push('### 前后文和同一事件的陈述', ...(related.length ? relatedStatementText(db, related) : ['（无）']));
  return out.join('\n');
}

export function checkViewCatalogue(db: Database): string {
  const own = categoryRules(db)
    .filter((r) => r.action === 'promote')
    .map((r) => r.label);
  return [
    `类别：${CHRONICLE_CLARIFICATION_CATEGORIES.join('、')}；对不上就用 other，并写 custom_label 与 custom_reason。`,
    ...(own.length ? [`用户已加成一类的自定类别（用 other 加这个 custom_label）：${own.join('、')}。`] : []),
    `块：${CHRONICLE_CHECK_VIEW_BLOCK_KINDS.filter((k) => k !== 'change-list').join('、')}（change-list 由 Host 试写生成，不要写）。`,
    `原语：${PLAN_OPS.join('、')}；create 的类型 ${CREATABLE_TYPES.join('、')}；alias 的属性 ${ALIAS_ATTRIBUTES.join('、')}。`,
  ].join('\n');
}
