import { createHash } from 'node:crypto';

import type { Database as DatabaseType } from 'better-sqlite3';

import { pairKey, parseStringArray } from './db/helpers.js';
import { STATEMENT_ATTRIBUTES } from './db/statements.js';
import { TIER_BACKLOG, type NewSuspect } from './db/check-suspects.js';
import { inspectTextValue } from './record-text-integrity.js';

export function existingMergePairs(db: DatabaseType): Map<string, number> {
  const rows = db
    .prepare(
      `SELECT id, related_entity_ids FROM clarification_requests WHERE request_type = 'entity_merge' ORDER BY id`,
    )
    .all() as Array<{ id: number; related_entity_ids: string | null }>;
  const map = new Map<string, number>();
  for (const r of rows) {
    const ids = parseStringArray(r.related_entity_ids)
      .map((x) => Number(x))
      .filter((n) => Number.isInteger(n));
    if (ids.length >= 2 && !map.has(pairKey(ids[0], ids[1]))) map.set(pairKey(ids[0], ids[1]), r.id);
  }
  return map;
}

export function mergeQuestion(aName: string, bName: string): string {
  return `「${aName}」和「${bName}」看起来可能是同一个，要把它们合并成一条记录吗？如果不是同一个，告诉我就行。`;
}
const STATEMENT_RULE_VERSION = 'statement-rules-v1';

const hash = (parts: unknown[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

const LIVE = (alias: string) => `${alias}.retracted_at IS NULL AND ${alias}.rank != 'deprecated'`;

const ATTRIBUTE = new Map(STATEMENT_ATTRIBUTES.map((a) => [a.key, a]));

interface StatementRow {
  id: number;
  fragment_id: number;
  subject_id: number;
  subject_name: string;
  attribute: string | null;
  object_id: number | null;
  object_name: string | null;
  value: string | null;
  content: string;
  valid_from: string | null;
  valid_to: string | null;
  rank: string;
}

const STATEMENT_SELECT = `
  SELECT s.id, s.fragment_id, s.subject_id, subj.display_name AS subject_name, s.attribute, s.object_id,
         obj.display_name AS object_name, s.value, s.content, s.valid_from, s.valid_to, s.rank
    FROM statements s
    JOIN entities subj ON subj.id = s.subject_id
    LEFT JOIN entities obj ON obj.id = s.object_id`;

function requestTypeFor(attribute: string | null): string {
  const spec = attribute ? ATTRIBUTE.get(attribute) : undefined;
  if (attribute === 'gender') return 'person_gender';
  if (spec?.valueType === 'date') return 'date_conflict';
  if (spec?.valueType === 'entity') return 'relation_conflict';
  return 'narrative_conflict';
}

function dayRange(value: string): { low: string; high: string } | null {
  const m = /^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?$/.exec(value);
  if (!m) return null;
  const [, y, mo, d] = m;
  if (d) return { low: value, high: value };
  if (mo) return { low: `${y}-${mo}-01`, high: `${y}-${mo}-31` };
  return { low: `${y}-01-01`, high: `${y}-12-31` };
}

export interface StatementConflict {
  targetId: string;
  fingerprint: string;
  dedupKey: string;
  request: {
    type: string;
    risk: 'high' | 'medium' | 'low';
    question: string;
    context: { evidence: string; statement_ids: number[]; statement_link_id?: number };
    fragmentIds: number[];
    entityIds: number[];
    eventIds: number[];
  };
}

export function findStatementConflicts(db: DatabaseType): StatementConflict[] {
  const out: StatementConflict[] = [];
  const byId = new Map<number, StatementRow>();
  const load = (ids: number[]): void => {
    const missing = ids.filter((id) => !byId.has(id));
    if (missing.length === 0) return;
    const rows = db
      .prepare(`${STATEMENT_SELECT} WHERE s.id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(missing)) as StatementRow[];
    for (const r of rows) byId.set(r.id, r);
  };

  const links = db
    .prepare(
      `SELECT l.id, l.from_id, l.to_id FROM statement_links l
         JOIN statements a ON a.id = l.from_id JOIN statements b ON b.id = l.to_id
        WHERE l.kind = 'contradicts' AND ${LIVE('a')} AND ${LIVE('b')}
        ORDER BY l.id`,
    )
    .all() as Array<{ id: number; from_id: number; to_id: number }>;
  load(links.flatMap((l) => [l.from_id, l.to_id]));
  for (const l of links) {
    const a = byId.get(l.from_id);
    const b = byId.get(l.to_id);
    if (!a || !b) continue;
    const label = (a.attribute && ATTRIBUTE.get(a.attribute)?.label) ?? '说法';
    const [lo, hi] = a.id < b.id ? [a, b] : [b, a];
    out.push({
      targetId: `link:${l.id}`,
      fingerprint: hash([STATEMENT_RULE_VERSION, 'link', statementState(lo), statementState(hi)]),
      dedupKey: `statements:${lo.id}:${hi.id}`,
      request: {
        type: requestTypeFor(a.attribute),
        risk: 'medium',
        question: `关于「${a.subject_name}」的${label}，一处说「${lo.content}」，另一处说「${hi.content}」，哪个对？如果两种说法在不同时间都成立，也告诉我。`,
        context: {
          evidence: 'host statement check: contradicts link',
          statement_ids: [lo.id, hi.id],
          statement_link_id: l.id,
        },
        fragmentIds: [...new Set([lo.fragment_id, hi.fragment_id])].sort((x, y) => x - y),
        entityIds: [...new Set([a.subject_id, b.subject_id])].sort((x, y) => x - y),
        eventIds: [],
      },
    });
  }

  const mirrors = db
    .prepare(
      `SELECT x.id AS x_id, y.id AS y_id FROM statements x
         JOIN statements y ON y.attribute = 'parent_of' AND y.subject_id = x.object_id AND y.object_id = x.subject_id
        WHERE x.attribute = 'parent_of' AND x.subject_id < x.object_id AND ${LIVE('x')} AND ${LIVE('y')}
        ORDER BY x.id, y.id`,
    )
    .all() as Array<{ x_id: number; y_id: number }>;
  load(mirrors.flatMap((m) => [m.x_id, m.y_id]));
  const seenMirror = new Set<string>();
  for (const m of mirrors) {
    const x = byId.get(m.x_id);
    const y = byId.get(m.y_id);
    if (!x || !y || x.object_id === null) continue;
    const key = `mirror:${x.subject_id}:${x.object_id}`;
    if (seenMirror.has(key)) continue;
    seenMirror.add(key);
    out.push({
      targetId: key,
      fingerprint: hash([STATEMENT_RULE_VERSION, 'mirror', statementState(x), statementState(y)]),
      dedupKey: key,
      request: {
        type: 'relation_conflict',
        risk: 'medium',
        question: `记录里「${x.subject_name}」和「${x.object_name ?? ''}」互相都是对方的父母，这种关系应该只有一个方向，是哪一边搞反了吗？`,
        context: { evidence: 'host statement check: parent_of both ways', statement_ids: [x.id, y.id] },
        fragmentIds: [...new Set([x.fragment_id, y.fragment_id])].sort((p, q) => p - q),
        entityIds: [x.subject_id, x.object_id],
        eventIds: [],
      },
    });
  }

  const timed = db
    .prepare(`${STATEMENT_SELECT} WHERE s.valid_from IS NOT NULL AND s.valid_to IS NOT NULL AND ${LIVE('s')}`)
    .all() as StatementRow[];
  for (const s of timed) {
    const from = dayRange(s.valid_from!);
    const to = dayRange(s.valid_to!);
    if (!from || !to || from.low <= to.high) continue;
    out.push({
      targetId: `time:${s.id}`,
      fingerprint: hash([STATEMENT_RULE_VERSION, 'time', statementState(s)]),
      dedupKey: `time:${s.id}`,
      request: {
        type: 'date_conflict',
        risk: 'medium',
        question: `「${s.subject_name}」的这条记录「${s.content}」，开始时间（${s.valid_from}）比结束时间（${s.valid_to}）还晚，是不是写反了？`,
        context: { evidence: 'host statement check: time ends before it starts', statement_ids: [s.id] },
        fragmentIds: [s.fragment_id],
        entityIds: [s.subject_id],
        eventIds: [],
      },
    });
  }
  return out;
}

function statementState(s: StatementRow): unknown[] {
  return [s.id, s.subject_name, s.object_name, s.attribute, s.value, s.content, s.valid_from, s.valid_to, s.rank];
}

function existingStatementRequests(db: DatabaseType): Map<string, number> {
  const rows = db
    .prepare(
      `SELECT id, context FROM clarification_requests
        WHERE json_valid(context) AND json_extract(context, '$.statement_ids') IS NOT NULL ORDER BY id`,
    )
    .all() as Array<{ id: number; context: string }>;
  const map = new Map<string, number>();
  const put = (key: string, id: number) => {
    if (!map.has(key)) map.set(key, id);
  };
  for (const r of rows) {
    const ctx = JSON.parse(r.context) as { evidence?: string; statement_ids?: unknown };
    const ids = Array.isArray(ctx.statement_ids) ? ctx.statement_ids.map(Number).filter(Number.isInteger) : [];
    if (ids.length === 2 && ctx.evidence === 'host statement check: contradicts link') {
      const [lo, hi] = ids[0]! < ids[1]! ? ids : [ids[1]!, ids[0]!];
      put(`statements:${lo}:${hi}`, r.id);
    }
    if (ids.length === 1 && ctx.evidence === 'host statement check: time ends before it starts') {
      put(`time:${ids[0]}`, r.id);
    }
  }
  const mirrors = db
    .prepare(
      `SELECT id, related_entity_ids FROM clarification_requests
        WHERE json_valid(context) AND json_extract(context, '$.evidence') = 'host statement check: parent_of both ways'
        ORDER BY id`,
    )
    .all() as Array<{ id: number; related_entity_ids: string | null }>;
  for (const r of mirrors) {
    const ids = (JSON.parse(r.related_entity_ids ?? '[]') as unknown[]).map(Number).filter(Number.isInteger);
    if (ids.length === 2) put(`mirror:${Math.min(ids[0]!, ids[1]!)}:${Math.max(ids[0]!, ids[1]!)}`, r.id);
  }
  return map;
}

interface PendingIdentity {
  id: number;
  entity_a: number;
  entity_b: number;
  reason: string;
  a_name: string;
  b_name: string;
}

function pendingIdentityLinks(db: DatabaseType): PendingIdentity[] {
  return db
    .prepare(
      `SELECT l.id, l.entity_a, l.entity_b, l.reason, a.display_name AS a_name, b.display_name AS b_name
         FROM entity_identity_links l
         JOIN entities a ON a.id = l.entity_a JOIN entities b ON b.id = l.entity_b
        WHERE l.status = 'pending' AND a.merged_into IS NULL AND b.merged_into IS NULL
        ORDER BY l.id`,
    )
    .all() as PendingIdentity[];
}

const EDGE_FLAG_NOTES: Record<string, string> = {
  self_edge: '主语和宾语是同一个档案',
  missing_object: '宾语指向的档案不存在',
  merged_endpoint: '主语或宾语指向已并入别处的档案',
  object_type_mismatch: '宾语的档案类型和这种关系对不上',
};

function edgeFlags(db: DatabaseType): Array<{ id: number; fragmentId: number; subjectId: number; flags: string[] }> {
  const rows = db
    .prepare(
      `SELECT s.id, s.fragment_id, s.subject_id, s.object_id, s.attribute, subj.merged_into AS subj_merged,
              obj.id AS obj_exists, obj.type AS obj_type, obj.merged_into AS obj_merged
         FROM statements s
         JOIN entities subj ON subj.id = s.subject_id
         LEFT JOIN entities obj ON obj.id = s.object_id
        WHERE s.object_id IS NOT NULL AND ${LIVE('s')}`,
    )
    .all() as Array<{
    id: number;
    fragment_id: number;
    subject_id: number;
    object_id: number;
    attribute: string | null;
    subj_merged: number | null;
    obj_exists: number | null;
    obj_type: string | null;
    obj_merged: number | null;
  }>;
  const out: Array<{ id: number; fragmentId: number; subjectId: number; flags: string[] }> = [];
  for (const r of rows) {
    const flags: string[] = [];
    if (r.subject_id === r.object_id) flags.push('self_edge');
    if (r.obj_exists === null) flags.push('missing_object');
    if (r.subj_merged !== null || r.obj_merged !== null) flags.push('merged_endpoint');
    const allowed = r.attribute ? ATTRIBUTE.get(r.attribute)?.objectTypes : undefined;
    if (allowed && r.obj_type && !allowed.includes(r.obj_type)) flags.push('object_type_mismatch');
    if (flags.length > 0) out.push({ id: r.id, fragmentId: r.fragment_id, subjectId: r.subject_id, flags });
  }
  return out;
}

function textFlags(db: DatabaseType): Array<{ id: number; fragmentId: number; notes: string[] }> {
  const rows = db.prepare(`SELECT id, fragment_id, content FROM statements s WHERE ${LIVE('s')}`).all() as Array<{
    id: number;
    fragment_id: number;
    content: string;
  }>;
  const out: Array<{ id: number; fragmentId: number; notes: string[] }> = [];
  for (const r of rows) {
    const notes = inspectTextValue('content', r.content).map((f) => `${f.flag}：${f.excerpt}`);
    if (notes.length > 0) out.push({ id: r.id, fragmentId: r.fragment_id, notes });
  }
  return out;
}

export function scanRules(db: DatabaseType): NewSuspect[] {
  const out: NewSuspect[] = [];
  const asked = existingStatementRequests(db);
  for (const c of findStatementConflicts(db)) {
    if (asked.has(c.dedupKey)) continue;
    out.push({
      source: 'rule',
      rule: c.targetId.split(':')[0] === 'link' ? 'contradicts' : c.targetId.split(':')[0]!,
      tier: TIER_BACKLOG,
      fragmentId: c.request.fragmentIds[0] ?? null,
      statementIds: c.request.context.statement_ids,
      entityIds: c.request.entityIds,
      aspect: 'contradiction',
      note: c.request.question,
    });
  }
  const merges = existingMergePairs(db);
  for (const p of pendingIdentityLinks(db)) {
    if (merges.has(pairKey(p.entity_a, p.entity_b))) continue;
    out.push({
      source: 'rule',
      rule: 'identity_link',
      tier: TIER_BACKLOG,
      statementIds: [],
      entityIds: [p.entity_a, p.entity_b],
      aspect: 'identity',
      note: `「${p.a_name}」和「${p.b_name}」可能是同一个：${p.reason}`,
    });
  }
  for (const e of edgeFlags(db))
    out.push({
      source: 'rule',
      rule: `edge:${e.flags.join(',')}`,
      tier: TIER_BACKLOG,
      fragmentId: e.fragmentId,
      statementIds: [e.id],
      entityIds: [e.subjectId],
      aspect: 'reference',
      note: e.flags.map((f) => EDGE_FLAG_NOTES[f] ?? f).join('；'),
    });
  for (const t of textFlags(db))
    out.push({
      source: 'rule',
      rule: 'text',
      tier: TIER_BACKLOG,
      fragmentId: t.fragmentId,
      statementIds: [t.id],
      aspect: 'content',
      note: t.notes.join('；'),
    });
  return out;
}
