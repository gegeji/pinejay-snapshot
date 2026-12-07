import { createHash } from 'node:crypto';

import type { Database } from 'better-sqlite3';

import { dbVersionMarker } from './row-decode.js';
import { normalizeHan } from './han-normalize.js';
import { parseStringArray } from './helpers.js';

export const IDENTITY_RULE_VERSION = 'identity-v1';

export type IdentitySignal =
  'same-name' | 'name-one-char' | 'name-contains' | 'too-many-parents' | 'two-current-spouses' | 'identity-link';

export interface IdentityCandidate {
  targetId: string;
  fingerprint: string;
  a: number;
  b: number;
  signals: IdentitySignal[];
}

interface LiveEntity {
  id: number;
  type: string;
  canonical_name: string;
  display_name: string;
  aliases: string[];
}

function normName(name: string): string {
  return normalizeHan(name.replace(/［[^］]*］/g, '').replace(/\s+/g, '')).toLowerCase();
}

const ORDINALS = new Set([...'大小二三四五六七八九十老幺']);
const DESCRIPTOR =
  /的|男友|女友|男朋友|女朋友|丈夫|妻子|老公|老婆|父亲|母亲|爸爸|妈妈|前夫|前妻|师弟|师妹|师兄|师姐|主任|同学|儿子|女儿|哥哥|姐姐|弟弟|妹妹|爷爷|奶奶|外公|外婆/;

function nameSignal(a: string, b: string): IdentitySignal | null {
  if (a.length < 2 || b.length < 2 || a === b) return null;
  if (a.length === b.length) {
    const diff = [...a].flatMap((c, i) => (c === b[i] ? [] : [[c, b[i]]]));
    if (diff.length !== 1) return null;
    const [x, y] = diff[0];
    return ORDINALS.has(x) || ORDINALS.has(y) ? null : 'name-one-char';
  }
  const [shorter, longer] = a.length < b.length ? [a, b] : [b, a];
  if (!longer.includes(shorter)) return null;
  return DESCRIPTOR.test(longer.replace(shorter, '')) ? null : 'name-contains';
}

const pairId = (x: number, y: number) => (x < y ? `${x}:${y}` : `${y}:${x}`);

function fingerprintOf(a: LiveEntity, b: LiveEntity): string {
  const profile = (e: LiveEntity) => [e.id, e.type, e.canonical_name, e.display_name, [...e.aliases].sort()];
  return createHash('sha256')
    .update(JSON.stringify([IDENTITY_RULE_VERSION, profile(a), profile(b)]))
    .digest('hex');
}

export function identityCandidates(db: Database): readonly IdentityCandidate[] {
  const marker = dbVersionMarker(db);
  const cached = CANDIDATES.get(db);
  if (cached?.marker === marker) return cached.pairs;
  const pairs = Object.freeze(listIdentityCandidates(db));
  CANDIDATES.set(db, { marker, pairs });
  return pairs;
}

const CANDIDATES = new WeakMap<Database, { marker: string | null; pairs: readonly IdentityCandidate[] }>();

function listIdentityCandidates(db: Database): IdentityCandidate[] {
  const entities = (
    db
      .prepare(
        `SELECT id, type, canonical_name, display_name, COALESCE(aliases, '[]') AS aliases
           FROM entities WHERE merged_into IS NULL`,
      )
      .all() as Array<Omit<LiveEntity, 'aliases'> & { aliases: string }>
  ).map((e) => ({ ...e, aliases: parseStringArray(e.aliases) }));
  const byId = new Map(entities.map((e) => [e.id, e]));
  const found = new Map<string, Set<IdentitySignal>>();
  const add = (x: number, y: number, signal: IdentitySignal) => {
    if (x === y || !byId.has(x) || !byId.has(y)) return;
    const key = pairId(x, y);
    if (!found.has(key)) found.set(key, new Set());
    found.get(key)!.add(signal);
  };

  const byName = new Map<string, number[]>();
  for (const e of entities)
    for (const name of new Set([e.canonical_name, e.display_name, ...e.aliases].map(normName).filter(Boolean)))
      byName.set(name, [...(byName.get(name) ?? []), e.id]);
  for (const ids of byName.values())
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) add(ids[i], ids[j], 'same-name');

  const people = entities.filter((e) => e.type === 'person').map((e) => ({ id: e.id, name: normName(e.display_name) }));
  for (let i = 0; i < people.length; i++)
    for (let j = i + 1; j < people.length; j++) {
      const signal = nameSignal(people[i].name, people[j].name);
      if (signal) add(people[i].id, people[j].id, signal);
    }

  const groupsOf = (sql: string) => {
    const groups = new Map<number, number[]>();
    for (const { k, v } of db.prepare(sql).all() as Array<{ k: number; v: number }>)
      groups.set(k, [...(groups.get(k) ?? []), v]);
    return [...groups.values()];
  };
  const live = `s.retracted_at IS NULL AND s.rank != 'deprecated'`;
  for (const parents of groupsOf(
    `SELECT DISTINCT s.object_id AS k, s.subject_id AS v FROM statements s WHERE ${live} AND s.attribute = 'parent_of'`,
  ))
    if (parents.length > 2)
      for (let i = 0; i < parents.length; i++)
        for (let j = i + 1; j < parents.length; j++) add(parents[i], parents[j], 'too-many-parents');
  for (const spouses of groupsOf(
    `SELECT DISTINCT s.subject_id AS k, s.object_id AS v FROM statements s
      WHERE ${live} AND s.attribute = 'spouse_of' AND s.valid_to IS NULL AND COALESCE(s.ended, 0) = 0
     UNION SELECT DISTINCT s.object_id AS k, s.subject_id AS v FROM statements s
      WHERE ${live} AND s.attribute = 'spouse_of' AND s.valid_to IS NULL AND COALESCE(s.ended, 0) = 0`,
  ))
    if (spouses.length > 1)
      for (let i = 0; i < spouses.length; i++)
        for (let j = i + 1; j < spouses.length; j++) add(spouses[i], spouses[j], 'two-current-spouses');

  const links = db.prepare(`SELECT entity_a, entity_b, status FROM entity_identity_links`).all() as Array<{
    entity_a: number;
    entity_b: number;
    status: string;
  }>;
  for (const l of links) if (l.status === 'pending') add(l.entity_a, l.entity_b, 'identity-link');
  for (const l of links) if (l.status === 'different') found.delete(pairId(l.entity_a, l.entity_b));

  return [...found.entries()].map(([key, signals]) => {
    const [a, b] = key.split(':').map(Number);
    return { targetId: key, fingerprint: fingerprintOf(byId.get(a)!, byId.get(b)!), a, b, signals: [...signals] };
  });
}

export function identityMaterials(db: Database, targetIds: string[]) {
  const candidates = new Map(identityCandidates(db).map((c) => [c.targetId, c]));
  const entity = db.prepare(`SELECT id, type, canonical_name, display_name, aliases FROM entities WHERE id = ?`);
  const statements = db.prepare(
    `SELECT s.id, s.kind, s.attribute, s.content, s.excerpt, s.fragment_id, s.said_at, s.valid_from, s.valid_to,
            subj.display_name AS subject, obj.display_name AS object, h.display_name AS holder
       FROM statements s JOIN entities subj ON subj.id = s.subject_id
       LEFT JOIN entities obj ON obj.id = s.object_id LEFT JOIN entities h ON h.id = s.holder_id
      WHERE s.retracted_at IS NULL AND (s.subject_id = $id OR s.object_id = $id OR s.holder_id = $id)
      ORDER BY s.id DESC LIMIT 30`,
  );
  const total = db.prepare(
    `SELECT COUNT(*) AS n FROM statements
      WHERE retracted_at IS NULL AND (subject_id = $id OR object_id = $id OR holder_id = $id)`,
  );
  const together = db.prepare(
    `SELECT f.id, f.conversation_date, substr(f.raw_text, 1, 400) AS text FROM fragments f
      WHERE f.id IN (SELECT fragment_id FROM statements WHERE retracted_at IS NULL AND $a IN (subject_id, object_id))
        AND f.id IN (SELECT fragment_id FROM statements WHERE retracted_at IS NULL AND $b IN (subject_id, object_id))
      ORDER BY f.id DESC LIMIT 5`,
  );
  const profile = (id: number) => ({
    ...(entity.get(id) as object),
    statement_count: (total.get({ id }) as { n: number }).n,
    statements: statements.all({ id }),
  });
  return targetIds.flatMap((targetId) => {
    const c = candidates.get(targetId);
    if (!c) return [];
    return [
      {
        targetId,
        signals: c.signals,
        a: profile(c.a),
        b: profile(c.b),
        mentioned_together: together.all({ a: c.a, b: c.b }),
      },
    ];
  });
}
