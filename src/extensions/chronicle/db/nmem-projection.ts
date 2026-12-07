import type Database from 'better-sqlite3';
import { viewOccurrence, viewProfile, type ProfileAttribute, type ViewStatement } from './views.js';

export interface ProjectionMemory {
  id: string;
  title: string;
  content: string;
  layer: 'entities' | 'occurrences';
}
export interface ProjectionLink {
  source: string;
  target: string;
  type: string;
  reason: string;
}
export interface Projection {
  memories: ProjectionMemory[];
  links: ProjectionLink[];
}

export const PROJECTION_ID = /^chr-(?:en|oc)-\d+(?:-part-\d+)?$/;
export const RETIRED_PROJECTION_ID = /^chr-(?:ev|ob|jr|ls)-\d+$/;

export function projectionPages(memory: ProjectionMemory): ProjectionMemory[] {
  const limit = 30000;
  if (memory.content.length <= limit) return [memory];
  const pages: ProjectionMemory[] = [];
  let remaining = memory.content;
  while (remaining.length) {
    let end = Math.min(limit, remaining.length);
    if (end < remaining.length) {
      const newline = remaining.lastIndexOf('\n', end - 1);
      if (newline > 0) end = newline + 1;
      else if (/[\uD800-\uDBFF]/.test(remaining[end - 1])) end--;
    }
    const part = pages.length + 1;
    pages.push({
      ...memory,
      id: part === 1 ? memory.id : `${memory.id}-part-${part}`,
      title: `${memory.title}（${part}）`,
      content: remaining.slice(0, end),
    });
    remaining = remaining.slice(end);
  }
  return pages;
}

function statementLine(s: ViewStatement): string {
  return `- ${s.content}（${s.kind}；持有人：${s.holder ?? '不明'}；讲述：${s.said_at}；有效：${s.valid_from ?? '未注明'}${s.valid_to ? ` 至 ${s.valid_to}` : s.ended ? '，已结束，结束时间未说' : ''}；采信：${s.rank}；陈述 #${s.id}，片段 #${s.fragment_id}）`;
}

export function buildNmemProjection(db: Database.Database, limit?: number): Projection {
  const entities = db
    .prepare(
      `SELECT e.id, e.type, e.display_name FROM entities e
    WHERE e.merged_into IS NULL AND NOT EXISTS (
      SELECT 1 FROM entity_negations n WHERE n.removed_at IS NULL
        AND (n.name = e.canonical_name OR n.name = e.display_name)) ORDER BY e.id LIMIT ?`,
    )
    .all(limit ?? -1) as Array<{ id: number; type: string; display_name: string }>;
  const ids = new Map(entities.map((e) => [e.id, `chr-${e.type === 'occurrence' ? 'oc' : 'en'}-${e.id}`]));
  const memories: ProjectionMemory[] = [];
  const links: ProjectionLink[] = [];
  const addLink = (from: number, to: number, type: string, reason: string) => {
    const source = ids.get(from),
      target = ids.get(to);
    if (source && target && source !== target) links.push({ source, target, type, reason });
  };
  for (const e of entities) {
    const text: string[] = [
      `${e.display_name}（${e.type}）`,
      '这是 Chronicle 陈述视图的派生副本。原始片段和陈述是权威来源。',
    ];
    if (e.type === 'occurrence') {
      const v = viewOccurrence({ occurrence_id: e.id }, db);
      const occurrence = v.occurrence as { date: string | null };
      if (occurrence.date) text.push(`发生时间：${occurrence.date}`);
      for (const key of ['place', 'fulfills'] as const) {
        const s = v[key] as ViewStatement | null;
        if (s) {
          text.push(statementLine(s));
          if (s.object_id !== null) addLink(e.id, s.object_id, s.attribute!, statementLine(s));
        }
      }
      for (const t of v.tellings as Array<{ said_at: string; statements: ViewStatement[] }>) {
        text.push(`讲述 ${t.said_at}`, ...t.statements.map(statementLine));
      }
      for (const p of v.people as Array<{ id: number; name: string }>)
        addLink(e.id, p.id, 'participant', `陈述涉及：${p.name}`);
      const parent = v.parent as { id: number; title: string } | null;
      if (parent) addLink(e.id, parent.id, 'part_of', `归档于：${parent.title}`);
    } else {
      const v = viewProfile({ entity_id: e.id, limit: 200 }, db);
      text.push(`陈述总数：${v.statement_count}`);
      for (const a of v.attributes as ProfileAttribute[]) {
        text.push(`${a.label}${a.conflict ? '（说法冲突，未裁定）' : ''}`, ...a.current.map(statementLine));
        for (const s of a.current) if (s.object_id !== null) addLink(e.id, s.object_id, a.key, statementLine(s));
        if (a.history.length) text.push('以往说法：', ...a.history.map(statementLine));
      }
      for (const kind of ['facts', 'happened', 'views', 'plans'] as const) {
        text.push(...(v[kind] as ViewStatement[]).map(statementLine));
      }
      text.push('无属性陈述每类最多列出最近 200 条；更多内容须查 Chronicle。');
    }
    const pages = projectionPages({
      id: ids.get(e.id)!,
      title: e.display_name,
      content: text.join('\n'),
      layer: e.type === 'occurrence' ? 'occurrences' : 'entities',
    });
    memories.push(...pages);
    for (const page of pages.slice(1))
      links.push({ source: page.id, target: pages[0].id, type: 'part_of', reason: '同一 Chronicle 档案的后续内容' });
  }
  const pairs = new Map<string, ProjectionLink>();
  for (const link of links) {
    const key = `${link.source}:${link.target}`;
    const prior = pairs.get(key);
    if (prior) prior.reason += `\n${link.type}：${link.reason}`;
    else pairs.set(key, { ...link });
  }
  return { memories, links: [...pairs.values()] };
}

export function staleProjectionIds(existing: Array<{ id: string; source?: string }>, projection: Projection): string[] {
  const current = new Set(projection.memories.map((m) => m.id));
  return existing
    .filter(
      (m) =>
        m.source === 'chronicle-export' &&
        (RETIRED_PROJECTION_ID.test(m.id) || (PROJECTION_ID.test(m.id) && !current.has(m.id))),
    )
    .map((m) => m.id);
}
