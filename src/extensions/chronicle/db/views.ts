import type Database from 'better-sqlite3';

import { draftVersionForFragment, latestDraftVersion } from './draft-versions.js';
import { attributeLabel, labelLocale } from './attribute-labels.js';
import { readEntitySummary } from './entity-summaries.js';
import { getReadonlyDb } from './connection.js';
import { ChronicleInvalidInputError, isCalendarDay, pageParam } from './helpers.js';
import {
  ATTRIBUTE_BY_KEY,
  endedBy,
  lowerBound,
  rankAsOfSql,
  STATEMENT_ATTRIBUTES,
  statementValueKey,
  statementValuesDiffer,
  upperBound,
  USER_ENTITY_ID,
} from './statements.js';

const DATE_RE = /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface ViewStatement {
  id: number;
  fragment_id: number;
  said_at: string;
  subject_id: number;
  subject: string;
  kind: string;
  attribute: string | null;
  object_id: number | null;
  object: string | null;
  value: string | null;
  content: string;
  excerpt: string;
  occurrence_id: number | null;
  occurrence_title: string | null;
  valid_from: string | null;
  valid_to: string | null;
  ended: number;
  holder_id: number | null;
  holder: string | null;
  hedged: number;
  rank: string;
  mention_count?: number;
  retellings?: ViewStatement[];
}

export interface ViewResult {
  view: string;
  [key: string]: unknown;
}

function asOfDay(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') return '9999-12-31';
  if (typeof raw !== 'string' || !DAY_RE.test(raw)) throw new ChronicleInvalidInputError('as_of must be YYYY-MM-DD');
  if (!isCalendarDay(raw)) throw new ChronicleInvalidInputError('as_of must be a valid date');
  return raw;
}

function requireId(raw: unknown, name: string): number {
  const n = typeof raw === 'string' ? Number(raw) : raw;
  if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0) {
    throw new ChronicleInvalidInputError(`${name} must be a positive integer`);
  }
  return n;
}

function relationshipDay(asOf: string): string {
  return asOf === '9999-12-31' ? new Date().toISOString().slice(0, 10) : asOf;
}

export const STATEMENT_SELECT = (asOf: string | null) => `
  SELECT s.id, s.fragment_id, s.said_at, s.subject_id, subj.display_name AS subject, s.kind, s.attribute,
         s.object_id, obj.display_name AS object, s.value, s.content, s.excerpt, s.occurrence_id,
         occ.display_name AS occurrence_title,
         s.valid_from, s.valid_to, s.ended, s.holder_id, h.display_name AS holder, s.hedged,
         ${asOf === null ? 's.rank' : rankAsOfSql('s', `'${asOf}'`)} AS rank
    FROM statements s
    JOIN entities subj ON subj.id = s.subject_id
    LEFT JOIN entities obj ON obj.id = s.object_id
    LEFT JOIN entities h ON h.id = s.holder_id
    LEFT JOIN entities occ ON occ.id = s.occurrence_id
   WHERE s.retracted_at IS NULL${asOf === null ? '' : ` AND s.said_at <= '${asOf}'`}`;

export function liveEntity(
  id: number,
  db: Database.Database = getReadonlyDb(),
): { id: number; type: string; canonical_name: string; display_name: string } {
  for (let at = id, hops = 0; hops < 10; hops++) {
    const row = db
      .prepare('SELECT id, type, canonical_name, display_name, merged_into FROM entities WHERE id = ?')
      .get(at) as
      | { id: number; type: string; canonical_name: string; display_name: string; merged_into: number | null }
      | undefined;
    if (!row) throw new Error(`entity ${id} not found`);
    if (row.merged_into === null) return row;
    at = row.merged_into;
  }
  throw new ChronicleInvalidInputError(`entity ${id} has a merge chain too long to follow`);
}

function covers(s: ViewStatement, day: string): boolean {
  if (s.valid_from === null && s.valid_to === null) return false;
  return (s.valid_from ? lowerBound(s.valid_from) : '0000-01-01') <= day && !endedBy(s, day);
}

const FEMALE_HEADS = new Set([...'母妻娘婆妈姨姑姐妹嫂婶奶嫲姥女媳妇']);
const MALE_HEADS = new Set([...'父夫丈爷公伯叔舅哥弟爸兄爹婿']);

export function genderFromTerm(term: string): 'female' | 'male' | null {
  for (const ch of [...term.trim()].reverse()) {
    if (FEMALE_HEADS.has(ch)) return 'female';
    if (MALE_HEADS.has(ch)) return 'male';
  }
  return null;
}

export interface ProfileAttribute {
  key: string;
  label: string;
  current: ViewStatement[];
  conflict: boolean;
  history: ViewStatement[];
}

export const PROFILE_SECTIONS = ['fact', 'happened', 'view', 'plan', 'mentioned_in', 'occurrences'] as const;
export type ProfileSection = (typeof PROFILE_SECTIONS)[number];
type StatementSection = Exclude<ProfileSection, 'occurrences'>;

function ownStatements(entityId: number, asOf: string, db: Database.Database, extra = ''): ViewStatement[] {
  return db
    .prepare(`${STATEMENT_SELECT(asOf)} AND s.subject_id = ?${extra} ORDER BY s.said_at DESC, s.id DESC`)
    .all(entityId) as ViewStatement[];
}

function statementsPointingHere(entityId: number, asOf: string, db: Database.Database, extra = ''): ViewStatement[] {
  return db
    .prepare(
      `${STATEMENT_SELECT(asOf)} AND s.object_id = ? AND s.subject_id != ?${extra} ORDER BY s.said_at DESC, s.id DESC`,
    )
    .all(entityId, entityId) as ViewStatement[];
}

function sectionStatements(
  section: StatementSection,
  own: ViewStatement[],
  pointingHere: ViewStatement[],
): ViewStatement[] {
  if (section === 'mentioned_in') return pointingHere.filter((s) => !s.attribute);
  return own.filter((s) => !s.attribute && s.kind === section && s.rank !== 'deprecated');
}

export interface Membership {
  personId: number;
  person: string;
  groupId: number;
  from: string | null;
  to: string | null;
}

function readMemberships(where: string, params: unknown[], asOf: string, db: Database.Database): Membership[] {
  const rows = db
    .prepare(
      `SELECT m.subject_id, subj.display_name AS person, m.object_id, m.said_at, m.valid_from, m.valid_to, m.ended
         FROM statements m
         JOIN entities subj ON subj.id = m.subject_id
         JOIN entities g ON g.id = m.object_id
        WHERE ${where} AND m.attribute = 'member_of' AND m.retracted_at IS NULL AND m.said_at <= ?
          AND g.type = 'group' AND g.merged_into IS NULL AND subj.type = 'person' AND subj.merged_into IS NULL
          AND ${rankAsOfSql('m', '?')} != 'deprecated'
        ORDER BY m.said_at DESC, m.id DESC`,
    )
    .all(...params, asOf, asOf) as Array<{
    subject_id: number;
    person: string;
    object_id: number;
    said_at: string;
    valid_from: string | null;
    valid_to: string | null;
    ended: number;
  }>;
  const found = new Map<string, Membership>();
  for (const r of rows) {
    const key = `${r.subject_id}:${r.object_id}`;
    let m = found.get(key);
    if (!m) {
      const ends = [r.valid_to ? upperBound(r.valid_to) : null, r.ended === 1 ? r.said_at : null].filter(
        (d): d is string => d !== null,
      );
      const to = ends.length ? ends.sort()[0]! : null;
      m = { personId: r.subject_id, person: r.person, groupId: r.object_id, from: null, to };
      found.set(key, m);
    }
    if (r.valid_from) {
      const from = lowerBound(r.valid_from);
      if (m.from === null || from < m.from) m.from = from;
    }
  }
  return [...found.values()];
}

function eventDate(occurrenceDate: string | null, statementDate: string | null): string | null {
  return occurrenceDate && DATE_RE.test(occurrenceDate) ? occurrenceDate : statementDate;
}

function withinMembership(m: Membership, date: string | null): boolean {
  if (!date) return true;
  return (m.from === null || upperBound(date) >= m.from) && (m.to === null || lowerBound(date) <= m.to);
}

function eventDateSql(occurrence: string): string {
  const title = `length(${occurrence}.display_name)`;
  const canonical = `${occurrence}.canonical_name`;
  return `COALESCE(CASE WHEN substr(${canonical}, 1, ${title} + 1) = ${occurrence}.display_name || '（'
      AND substr(${canonical}, ${title} + 2, 4) GLOB '[0-9][0-9][0-9][0-9]'
    THEN substr(${canonical}, ${title} + 2, length(${canonical}) - ${title} - 2) END, s.valid_from)`;
}

function membershipWindowSql(m: Membership, date: string): string {
  const bounds = [
    m.from === null ? null : `${date} || substr('-12-31', length(${date}) - 3) >= '${m.from}'`,
    m.to === null ? null : `${date} || substr('-01-01', length(${date}) - 3) <= '${m.to}'`,
  ].filter(Boolean);
  return bounds.length ? ` AND (${date} IS NULL OR (${bounds.join(' AND ')}))` : '';
}

/**
 * Statements about `direct` or the person's collectives within each membership.
 * The first clause only names entities, so SQLite can drive the query from the
 * subject and object indexes; the windows read the joined occurrence and are
 * checked after it. Group ids are written into the SQL rather than joined: a
 * correlated subquery here scans every statement.
 */
function aboutSql(direct: string[], memberships: Membership[], occurrence: string): string {
  const named = memberships.flatMap((m) => [`s.subject_id = ${m.groupId}`, `s.object_id = ${m.groupId}`]);
  const date = eventDateSql(occurrence);
  const windows = memberships.map(
    (m) => `((s.subject_id = ${m.groupId} OR s.object_id = ${m.groupId})${membershipWindowSql(m, date)})`,
  );
  return `(${[...direct, ...named].join(' OR ')}) AND (${[...direct, ...windows].join(' OR ')})`;
}

function membershipsOf(entityId: number, asOf: string, db: Database.Database): Membership[] {
  return readMemberships('m.subject_id = ?', [entityId], asOf, db);
}

export const collectiveHappenedSql = (memberships: Membership[], asOf: string): string =>
  `${STATEMENT_SELECT(asOf)} AND s.attribute IS NULL AND s.kind = 'happened' AND ${aboutSql([], memberships, 'occ')}`;

function collectiveHappened(memberships: Membership[], asOf: string, db: Database.Database): ViewStatement[] {
  if (memberships.length === 0) return [];
  return db.prepare(collectiveHappenedSql(memberships, asOf)).all() as ViewStatement[];
}

function withCollectiveHappened(
  own: ViewStatement[],
  entityId: number,
  asOf: string,
  db: Database.Database,
): ViewStatement[] {
  const seen = new Set(own.map((s) => s.id));
  const inherited = collectiveHappened(membershipsOf(entityId, asOf, db), asOf, db).filter((s) => !seen.has(s.id));
  if (inherited.length === 0) return own;
  return [...own, ...inherited].sort((a, b) => b.said_at.localeCompare(a.said_at) || b.id - a.id);
}

function addCollectiveMembers(
  people: Map<number, string>,
  mentions: Array<{ groupId: number; date: string | null }>,
  memberships: Membership[],
): void {
  for (const { groupId, date } of mentions) {
    for (const m of memberships) {
      if (m.groupId === groupId && withinMembership(m, date)) people.set(m.personId, m.person);
    }
  }
}

function membersOfGroups(groupIds: number[], asOf: string, db: Database.Database): Membership[] {
  const ids = [...new Set(groupIds)];
  return ids.length ? readMemberships(`m.object_id IN (${ids.join(',')})`, [], asOf, db) : [];
}

export function memberlessGroups(db: Database.Database): Array<{ id: number; name: string }> {
  const groups = db
    .prepare(
      `SELECT e.id, e.display_name AS name FROM entities e
        WHERE e.type = 'group' AND e.merged_into IS NULL
          AND (EXISTS (SELECT 1 FROM statements s WHERE s.subject_id = e.id AND s.retracted_at IS NULL)
            OR EXISTS (SELECT 1 FROM statements s WHERE s.object_id = e.id AND s.retracted_at IS NULL))
        ORDER BY e.id`,
    )
    .all() as Array<{ id: number; name: string }>;
  const withMembers = new Set(
    membersOfGroups(
      groups.map((g) => g.id),
      '9999-12-31',
      db,
    ).map((m) => m.groupId),
  );
  return groups.filter((g) => !withMembers.has(g.id));
}

const occurrenceFrom = (
  memberships: Membership[],
): string => `FROM statements s CROSS JOIN entities o ON o.id = s.occurrence_id
  WHERE s.retracted_at IS NULL AND s.said_at <= $as_of
    AND ${aboutSql(['s.subject_id = $entity', 's.object_id = $entity'], memberships, 'o')}
    AND ${rankAsOfSql('s', '$as_of')} != 'deprecated' AND o.merged_into IS NULL`;

export const profileOccurrenceSql = {
  page: (
    memberships: Membership[] = [],
  ): string => `SELECT o.id, o.display_name AS title, o.canonical_name, MIN(s.valid_from) AS date,
       COUNT(*) AS statements, MAX(s.said_at) AS last_said
  ${occurrenceFrom(memberships)}
  GROUP BY o.id ORDER BY last_said DESC, o.id DESC LIMIT $limit OFFSET $offset`,
  count: (memberships: Membership[] = []): string =>
    `SELECT COUNT(DISTINCT s.occurrence_id) AS n ${occurrenceFrom(memberships)}`,
};

function ownDate(title: string, canonicalName: string): string | null {
  return canonicalName.startsWith(`${title}（`) ? canonicalName.slice(title.length + 1, -1) : null;
}

function occurrencePage(entityId: number, asOf: string, limit: number, offset: number, db: Database.Database) {
  const sql = profileOccurrenceSql.page(membershipsOf(entityId, asOf, db));
  const rows = db.prepare(sql).all({ entity: entityId, as_of: asOf, limit, offset }) as Array<{
    id: number;
    title: string;
    canonical_name: string;
    date: string | null;
    statements: number;
    last_said: string;
  }>;
  return rows.map(({ canonical_name, ...o }) => ({ ...o, date: ownDate(o.title, canonical_name) ?? o.date }));
}

function occurrenceCount(entityId: number, asOf: string, db: Database.Database): number {
  const sql = profileOccurrenceSql.count(membershipsOf(entityId, asOf, db));
  return (db.prepare(sql).get({ entity: entityId, as_of: asOf }) as { n: number }).n;
}

export function viewProfileSection(
  input: { entity_id: unknown; section: unknown; as_of?: unknown; limit?: unknown; offset?: unknown },
  db: Database.Database = getReadonlyDb(),
): ViewResult {
  const asOf = asOfDay(input.as_of);
  if (typeof input.section !== 'string' || !(PROFILE_SECTIONS as readonly string[]).includes(input.section))
    throw new ChronicleInvalidInputError(`section must be one of ${PROFILE_SECTIONS.join(', ')}`);
  const section = input.section as ProfileSection;
  const limit = pageParam(input.limit, 'limit', 30, 1, 200);
  const offset = pageParam(input.offset, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
  const entity = liveEntity(requireId(input.entity_id, 'entity_id'), db);
  let rows: unknown[];
  let total: number;
  if (section === 'occurrences') {
    total = occurrenceCount(entity.id, asOf, db);
    rows = occurrencePage(entity.id, asOf, limit, offset, db);
  } else {
    const listed =
      section === 'mentioned_in'
        ? sectionStatements(section, [], statementsPointingHere(entity.id, asOf, db, ' AND s.attribute IS NULL'))
        : sectionStatements(
            section,
            section === 'happened'
              ? withCollectiveHappened(
                  ownStatements(entity.id, asOf, db, ` AND s.attribute IS NULL AND s.kind = 'happened'`),
                  entity.id,
                  asOf,
                  db,
                )
              : ownStatements(entity.id, asOf, db, ` AND s.attribute IS NULL AND s.kind = '${section}'`),
            [],
          );
    total = listed.length;
    rows = listed.slice(offset, offset + limit);
  }
  return {
    view: 'profile-section',
    entity_id: entity.id,
    section,
    as_of: asOf === '9999-12-31' ? null : asOf,
    rows,
    total,
    limit,
    offset,
    has_more: offset + rows.length < total,
  };
}

export function viewProfile(
  input: { entity_id: unknown; as_of?: unknown; limit?: unknown; lang?: unknown },
  db: Database.Database = getReadonlyDb(),
): ViewResult {
  const locale = labelLocale(input.lang);
  const asOf = asOfDay(input.as_of);
  const day = relationshipDay(asOf);
  const entity = liveEntity(requireId(input.entity_id, 'entity_id'), db);
  const limit = Math.min(Math.max(Number(input.limit ?? 30) || 30, 1), 200);
  const all = ownStatements(entity.id, asOf, db);
  const pointingHere = statementsPointingHere(entity.id, asOf, db);
  const mentionedIn = sectionStatements('mentioned_in', all, pointingHere);
  const incoming: ProfileAttribute[] = [];
  for (const spec of STATEMENT_ATTRIBUTES) {
    if (!spec.objectSide) continue;
    const rows = pointingHere.filter((s) => s.attribute === spec.key);
    if (rows.length === 0) continue;
    const bySubject = new Map<number, ViewStatement>();
    const history: ViewStatement[] = [];
    for (const s of rows) {
      if (s.rank === 'deprecated') {
        history.push(s);
        continue;
      }
      const first = bySubject.get(s.subject_id);
      if (first) first.retellings!.push(s);
      else bySubject.set(s.subject_id, Object.assign(s, { retellings: [] }));
    }
    for (const s of bySubject.values()) s.mention_count = new Set([s, ...s.retellings!].map((r) => r.fragment_id)).size;
    const current: ViewStatement[] = [];
    for (const s of bySubject.values()) (spec.changesOverTime && endedBy(s, day) ? history : current).push(s);
    incoming.push({
      key: spec.key,
      label: attributeLabel(spec.key, 'incoming', locale, spec.objectSide),
      current,
      conflict: false,
      history,
    });
  }
  const mentionedCount = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM statements s
          WHERE s.retracted_at IS NULL AND s.said_at <= ? AND s.object_id = ? AND s.subject_id != ?`,
      )
      .get(asOf, entity.id, entity.id) as { n: number }
  ).n;

  const byAttribute = new Map<string, ViewStatement[]>();
  for (const s of all) {
    if (s.attribute) byAttribute.set(s.attribute, [...(byAttribute.get(s.attribute) ?? []), s]);
  }

  const attributes: ProfileAttribute[] = [];
  for (const [key, rows] of byAttribute) {
    const valueOf = (s: ViewStatement): string => statementValueKey(key, s);
    const mentions = new Map<string, Set<number>>();
    for (const s of rows) {
      const value = valueOf(s);
      const fragments = mentions.get(value) ?? new Set<number>();
      fragments.add(s.fragment_id);
      mentions.set(value, fragments);
    }
    for (const s of rows) s.mention_count = mentions.get(valueOf(s))!.size;
    const spec = ATTRIBUTE_BY_KEY.get(key);
    const live = rows.filter((s) => s.rank !== 'deprecated');
    const history = rows.filter((s) => s.rank === 'deprecated');
    const distinct = (list: ViewStatement[]): ViewStatement[] => {
      const seen = new Set<string>();
      return list.filter((s) => (seen.has(valueOf(s)) ? false : (seen.add(valueOf(s)), true)));
    };
    let current: ViewStatement[];
    if (spec?.changesOverTime) {
      const latest = new Map<string, ViewStatement>();
      for (const s of live) if (!latest.has(valueOf(s))) latest.set(valueOf(s), s);
      const holding = live.filter((s) => !endedBy(latest.get(valueOf(s))!, day));
      if (!spec.singleValued) current = distinct(holding);
      else {
        const pick = holding.find((s) => s.rank === 'preferred') ?? holding.find((s) => covers(s, day)) ?? holding[0];
        current = pick ? [pick] : [];
      }
    } else if (!spec?.singleValued) {
      current = distinct(live);
    } else {
      const preferred = live.filter((s) => s.rank === 'preferred');
      current = preferred.length > 0 ? [preferred[0] as ViewStatement] : distinct(live);
    }
    const currentValues = new Set(current.map(valueOf));
    for (const s of current)
      s.retellings = live.filter((r) => r !== s && !current.includes(r) && valueOf(r) === valueOf(s));
    const earlier = new Map<string, ViewStatement>();
    for (const s of live) {
      if (current.includes(s) || currentValues.has(valueOf(s))) continue;
      const first = earlier.get(valueOf(s));
      if (first) first.retellings!.push(s);
      else earlier.set(valueOf(s), Object.assign(s, { retellings: [] }));
    }
    history.push(...earlier.values());
    attributes.push({
      key,
      label: attributeLabel(key, 'own', locale, spec?.subjectSide ?? spec?.label ?? key),
      current,
      conflict:
        !!spec?.singleValued &&
        !spec.changesOverTime &&
        current.some((a, i) => current.slice(i + 1).some((b) => statementValuesDiffer(key, a, b))),
      history,
    });
  }

  let gender: { value: string; source: 'statement' | 'address_term'; statement_ids: number[] } | null = null;
  const stated = attributes.find((a) => a.key === 'gender');
  if (stated && stated.current.length > 0) {
    gender = {
      value: stated.current.map((s) => s.value).join(' / '),
      source: 'statement',
      statement_ids: stated.current.map((s) => s.id),
    };
  } else {
    const terms = (stated ? [] : (byAttribute.get('addressed_as') ?? [])).filter(
      (s) => s.rank !== 'deprecated' && (s.object_id === null || s.object_id === USER_ENTITY_ID),
    );
    const kinds = new Set(terms.map((s) => genderFromTerm(s.value ?? '')).filter((g) => g !== null));
    if (kinds.size === 1) {
      gender = {
        value: [...kinds][0] === 'female' ? '女' : '男',
        source: 'address_term',
        statement_ids: terms.filter((s) => genderFromTerm(s.value ?? '') !== null).map((s) => s.id),
      };
    }
  }

  const names = db
    .prepare(
      `SELECT n.name, n.kind, n.perspective_id, p.display_name AS perspective FROM entity_names n
         LEFT JOIN entities p ON p.id = n.perspective_id
         LEFT JOIN statements s ON s.id = n.statement_id
        WHERE n.entity_id = ?
          AND (n.statement_id IS NULL OR s.retracted_at IS NULL OR EXISTS (
            SELECT 1 FROM statements o
             WHERE o.subject_id = n.entity_id AND o.value = n.name AND o.retracted_at IS NULL
               AND o.attribute = CASE n.kind WHEN 'name' THEN 'name' WHEN 'address_term' THEN 'addressed_as'
                                             ELSE 'misheard_as' END))
        ORDER BY n.kind, n.name`,
    )
    .all(entity.id);
  const occurrences = occurrencePage(entity.id, asOf, 20, 0, db);
  const kinds = {
    fact: sectionStatements('fact', all, pointingHere),
    happened: sectionStatements('happened', withCollectiveHappened(all, entity.id, asOf, db), pointingHere),
    view: sectionStatements('view', all, pointingHere),
    plan: sectionStatements('plan', all, pointingHere),
  };
  const saidDays = [...all, ...pointingHere].map((s) => s.said_at).sort();
  return {
    view: 'profile',
    as_of: asOf === '9999-12-31' ? null : asOf,
    entity: {
      ...entity,
      first_said_at: saidDays[0] ?? null,
      last_said_at: saidDays.at(-1) ?? null,
    },
    names,
    gender: entity.type === 'person' ? gender : null,
    collective:
      entity.type === 'group'
        ? (() => {
            const members = membersOfGroups([entity.id], asOf, db).length;
            return { kind: members > 0 ? 'named' : 'generic', members };
          })()
        : null,
    statement_count: all.length + mentionedCount,
    attributes,
    incoming,
    facts: kinds.fact.slice(0, limit),
    happened: kinds.happened.slice(0, limit),
    views: kinds.view.slice(0, limit),
    plans: kinds.plan.slice(0, limit),
    mentioned_in: mentionedIn.slice(0, limit),
    occurrences,
    counts: {
      fact: kinds.fact.length,
      happened: kinds.happened.length,
      view: kinds.view.length,
      plan: kinds.plan.length,
      mentioned_in: mentionedIn.length,
      occurrences: occurrenceCount(entity.id, asOf, db),
    },
    kinship: entity.type === 'person' && entity.id !== USER_ENTITY_ID ? kinshipTo(entity.id, asOf, db) : null,
    summary: asOf === '9999-12-31' ? readEntitySummary(db, entity.id) : null,
  };
}

type Step = 'f' | 'm' | 'p' | 'h' | 'w' | 'sp' | 's' | 'd' | 'c' | 'ob' | 'yb' | 'os' | 'ys' | 'b' | 'z' | 'sib';

interface KinEdge {
  to: number;
  step: Step;
  statement_id: number;
}

function genderOf(id: number, asOf: string, db: Database.Database): 'female' | 'male' | null {
  const rows = db
    .prepare(
      `SELECT s.attribute, s.value, s.object_id, ${rankAsOfSql('s', '?')} AS rank FROM statements s
        WHERE s.subject_id = ? AND s.retracted_at IS NULL AND s.said_at <= ? AND s.attribute IN ('gender', 'addressed_as')`,
    )
    .all(asOf, id, asOf) as Array<{ attribute: string; value: string | null; object_id: number | null; rank: string }>;
  const live = rows.filter((r) => r.rank !== 'deprecated');
  const stated = live.filter((r) => r.attribute === 'gender').map((r) => r.value ?? '');
  if (stated.length > 0) {
    const f = stated.some((v) => /女|^female$|^f$/i.test(v.trim()));
    const m = stated.some((v) => /男|^male$|^m$/i.test(v.trim()));
    return f === m ? null : f ? 'female' : 'male';
  }
  const kinds = new Set(
    live
      .filter((r) => r.attribute === 'addressed_as' && (r.object_id === null || r.object_id === USER_ENTITY_ID))
      .map((r) => genderFromTerm(r.value ?? ''))
      .filter((g) => g !== null),
  );
  return kinds.size === 1 ? ([...kinds][0] as 'female' | 'male') : null;
}

function birthOrder(id: number, asOf: string, db: Database.Database): string | null {
  const row = db
    .prepare(
      `SELECT s.value FROM statements s WHERE s.subject_id = ? AND s.attribute = 'birth_order'
        AND s.retracted_at IS NULL AND s.said_at <= ? AND ${rankAsOfSql('s', '?')} != 'deprecated'
        ORDER BY s.said_at DESC LIMIT 1`,
    )
    .get(id, asOf, asOf) as { value: string } | undefined;
  return row?.value ?? null;
}

function kinEdges(id: number, asOf: string, day: string, db: Database.Database): KinEdge[] {
  const rows = db
    .prepare(
      `SELECT s.id, s.subject_id, s.object_id, s.attribute, s.said_at, s.valid_to, s.ended FROM statements s
        WHERE s.retracted_at IS NULL AND s.said_at <= ? AND s.attribute IN ('parent_of', 'spouse_of', 'sibling_of')
          AND ? IN (s.subject_id, s.object_id) AND s.object_id IS NOT NULL
          AND ${rankAsOfSql('s', '?')} != 'deprecated'`,
    )
    .all(asOf, id, asOf) as Array<{
    id: number;
    subject_id: number;
    object_id: number;
    attribute: string;
    said_at: string;
    valid_to: string | null;
    ended: number | null;
  }>;
  const latestMarriage = new Map<number, (typeof rows)[number]>();
  for (const r of rows) {
    const other = r.subject_id === id ? r.object_id : r.subject_id;
    if (r.attribute !== 'spouse_of') continue;
    const seen = latestMarriage.get(other);
    if (!seen || r.said_at > seen.said_at || (r.said_at === seen.said_at && r.id > seen.id))
      latestMarriage.set(other, r);
  }
  const out: KinEdge[] = [];
  for (const r of rows) {
    const other = r.subject_id === id ? r.object_id : r.subject_id;
    if (r.attribute === 'spouse_of' && endedBy(latestMarriage.get(other)!, day)) continue;
    if (r.attribute === 'parent_of') {
      out.push({ to: other, step: r.subject_id === id ? 'c' : 'p', statement_id: r.id });
    } else if (r.attribute === 'spouse_of') {
      out.push({ to: other, step: 'sp', statement_id: r.id });
    } else {
      out.push({ to: other, step: 'sib', statement_id: r.id });
    }
  }
  return out;
}

const STEP_WORDS: Record<string, string> = { p: '父母', c: '子女', sp: '配偶', sib: '兄弟姐妹' };

function refine(step: Step, to: number, asOf: string, db: Database.Database): Step {
  const g = genderOf(to, asOf, db);
  if (step === 'p') return g === 'male' ? 'f' : g === 'female' ? 'm' : 'p';
  if (step === 'c') return g === 'male' ? 's' : g === 'female' ? 'd' : 'c';
  if (step === 'sp') return g === 'male' ? 'h' : g === 'female' ? 'w' : 'sp';
  if (step === 'sib') return g === 'male' ? 'b' : g === 'female' ? 'z' : 'sib';
  return step;
}

const STEP_LABEL: Record<Step, string> = {
  f: '父亲',
  m: '母亲',
  p: '父母',
  h: '丈夫',
  w: '妻子',
  sp: '配偶',
  s: '儿子',
  d: '女儿',
  c: '子女',
  ob: '哥哥',
  yb: '弟弟',
  os: '姐姐',
  ys: '妹妹',
  b: '兄弟',
  z: '姐妹',
  sib: '兄弟姐妹',
};

const TERMS: Record<string, string> = {
  f: '父亲',
  m: '母亲',
  h: '丈夫',
  w: '妻子',
  s: '儿子',
  d: '女儿',
  b: '兄弟',
  z: '姐妹',
  'f,f': '爷爷',
  'f,m': '奶奶',
  'm,f': '外公',
  'm,m': '外婆',
  'f,z': '姑妈',
  'm,b': '舅舅',
  'm,z': '姨妈',
  'f,b,w': '伯母或婶婶',
  'f,z,h': '姑父',
  'm,b,w': '舅妈',
  'm,z,h': '姨父',
  'f,b,s': '堂兄弟',
  'f,b,d': '堂姐妹',
  'f,z,s': '表兄弟',
  'f,z,d': '表姐妹',
  'm,b,s': '表兄弟',
  'm,b,d': '表姐妹',
  'm,z,s': '表兄弟',
  'm,z,d': '表姐妹',
  'b,s': '侄子',
  'b,d': '侄女',
  'z,s': '外甥',
  'z,d': '外甥女',
  's,s': '孙子',
  's,d': '孙女',
  'd,s': '外孙',
  'd,d': '外孙女',
  'h,f': '公公',
  'h,m': '婆婆',
  'w,f': '岳父',
  'w,m': '岳母',
  'f,f,f': '曾祖父',
  'f,f,m': '曾祖母',
};

export function kinshipTo(
  target: number,
  asOf: string,
  db: Database.Database = getReadonlyDb(),
): {
  path: Array<{ entity_id: number; name: string; step: string; statement_id: number }>;
  term: string | null;
  birth_orders: Record<number, string | null>;
} | null {
  const nameOf = (id: number) =>
    (db.prepare('SELECT display_name FROM entities WHERE id = ?').get(id) as { display_name: string } | undefined)
      ?.display_name ?? `#${id}`;
  const day = relationshipDay(asOf);
  const prev = new Map<number, { from: number; edge: KinEdge }>();
  const queue: Array<{ id: number; depth: number }> = [{ id: USER_ENTITY_ID, depth: 0 }];
  const seen = new Set([USER_ENTITY_ID]);
  while (queue.length > 0) {
    const { id, depth } = queue.shift() as { id: number; depth: number };
    if (id === target) break;
    if (depth >= 4) continue;
    for (const e of kinEdges(id, asOf, day, db)) {
      if (seen.has(e.to)) continue;
      seen.add(e.to);
      prev.set(e.to, { from: id, edge: e });
      queue.push({ id: e.to, depth: depth + 1 });
    }
  }
  if (!prev.has(target)) return null;
  const chain: Array<{ to: number; edge: KinEdge }> = [];
  for (let at = target; at !== USER_ENTITY_ID;) {
    const p = prev.get(at) as { from: number; edge: KinEdge };
    chain.unshift({ to: at, edge: p.edge });
    at = p.from;
  }
  const steps = chain.map((c) => refine(c.edge.step, c.to, asOf, db));
  const key = steps.join(',');
  let term: string | null = TERMS[key] ?? null;
  if (key === 'f,b') term = '伯父或叔父';
  if (key === 'b' || key === 'z') term = null;
  const birth_orders: Record<number, string | null> = {};
  for (const c of chain) if (c.edge.step === 'sib') birth_orders[c.to] = birthOrder(c.to, asOf, db);
  return {
    path: chain.map((c, i) => ({
      entity_id: c.to,
      name: nameOf(c.to),
      step: STEP_LABEL[steps[i] as Step] ?? STEP_WORDS[c.edge.step] ?? c.edge.step,
      statement_id: c.edge.statement_id,
    })),
    term,
    birth_orders,
  };
}

export function viewKinship(
  input: { entity_id: unknown; as_of?: unknown },
  db: Database.Database = getReadonlyDb(),
): ViewResult {
  const asOf = asOfDay(input.as_of);
  const entity = liveEntity(requireId(input.entity_id, 'entity_id'), db);
  const k = kinshipTo(entity.id, asOf, db);
  const terms = db
    .prepare(
      `SELECT s.id, s.value FROM statements s WHERE s.subject_id = ? AND s.attribute = 'addressed_as'
        AND (s.object_id IS NULL OR s.object_id = ?) AND s.retracted_at IS NULL AND s.said_at <= ?
        AND ${rankAsOfSql('s', '?')} != 'deprecated'`,
    )
    .all(entity.id, USER_ENTITY_ID, asOf, asOf) as Array<{ id: number; value: string }>;
  return { view: 'kinship', entity, derived: k, user_terms: terms };
}

interface OccurrenceDetail {
  people: Array<{ id: number; name: string }>;
  place: { id: number | null; name: string } | null;
  tellings: number;
  time: { from: string; to: string } | null;
}

function occurrenceDetails(ids: number[], asOf: string, db: Database.Database): Map<number, OccurrenceDetail> {
  const details = new Map(
    ids.map((id) => [
      id,
      {
        people: new Map<number, string>(),
        place: null as { id: number | null; name: string } | null,
        tellings: new Set<string>(),
        valid: [] as string[],
      },
    ]),
  );
  if (ids.length) {
    const rows = db
      .prepare(
        `
      SELECT s.occurrence_id, s.subject_id, s.object_id, s.said_at, s.attribute, s.value, s.valid_from,
             subj.display_name AS subject, subj.type AS subject_type,
             obj.display_name AS object, obj.type AS object_type,
             occ.display_name AS occurrence_title, occ.canonical_name AS occurrence_canonical,
             ${rankAsOfSql('s', '?')} AS rank
        FROM statements s JOIN entities subj ON subj.id = s.subject_id
        LEFT JOIN entities obj ON obj.id = s.object_id
        LEFT JOIN entities occ ON occ.id = s.occurrence_id
       WHERE s.retracted_at IS NULL AND s.said_at <= ?
         AND (s.occurrence_id IN (${ids.join(',')}) OR s.subject_id IN (${ids.join(',')}))
       ORDER BY s.said_at DESC, s.id DESC
    `,
      )
      .all(asOf, asOf) as Array<{
      occurrence_id: number | null;
      subject_id: number;
      object_id: number | null;
      said_at: string;
      attribute: string | null;
      value: string | null;
      valid_from: string | null;
      subject: string;
      subject_type: string;
      object: string | null;
      object_type: string | null;
      occurrence_title: string | null;
      occurrence_canonical: string | null;
      rank: string;
    }>;
    const collectives: Array<{ detail: { people: Map<number, string> }; groupId: number; date: string | null }> = [];
    for (const s of rows) {
      const detail = s.occurrence_id === null ? undefined : details.get(s.occurrence_id);
      if (detail) {
        detail.tellings.add(s.said_at);
        if (s.rank !== 'deprecated') {
          if (s.valid_from) detail.valid.push(s.valid_from);
          if (s.subject_type === 'person' || s.subject_type === 'group') detail.people.set(s.subject_id, s.subject);
          if (s.object_id !== null && s.object !== null && (s.object_type === 'person' || s.object_type === 'group')) {
            detail.people.set(s.object_id, s.object);
          }
          const date = eventDate(ownDate(s.occurrence_title!, s.occurrence_canonical!), s.valid_from);
          if (s.subject_type === 'group') collectives.push({ detail, groupId: s.subject_id, date });
          if (s.object_id !== null && s.object_type === 'group')
            collectives.push({ detail, groupId: s.object_id, date });
        }
      }
      const about = details.get(s.subject_id);
      if (about && !about.place && s.attribute === 'located_in' && s.rank !== 'deprecated' && (s.object || s.value)) {
        about.place = { id: s.object_id, name: (s.object || s.value) as string };
      }
    }
    const members = membersOfGroups(
      collectives.map((c) => c.groupId),
      asOf,
      db,
    );
    for (const c of collectives) addCollectiveMembers(c.detail.people, [c], members);
  }
  return new Map(
    [...details].map(([id, d]) => {
      const valid = d.valid.sort();
      return [
        id,
        {
          people: [...d.people].map(([pid, name]) => ({ id: pid, name })),
          place: d.place,
          tellings: d.tellings.size,
          time: valid.length ? { from: valid[0], to: valid[valid.length - 1] } : null,
        },
      ];
    }),
  );
}

export function viewOccurrence(
  input: { occurrence_id: unknown; as_of?: unknown },
  db: Database.Database = getReadonlyDb(),
): ViewResult {
  const asOf = asOfDay(input.as_of);
  const occ = liveEntity(requireId(input.occurrence_id, 'occurrence_id'), db);
  if (occ.type !== 'occurrence')
    throw new ChronicleInvalidInputError(`entity ${occ.id} is a ${occ.type}, not an occurrence`);
  const date = ownDate(occ.display_name, occ.canonical_name);
  const statements = db
    .prepare(`${STATEMENT_SELECT(asOf)} AND s.occurrence_id = ? ORDER BY s.said_at, s.id`)
    .all(occ.id) as ViewStatement[];
  const about = db
    .prepare(`${STATEMENT_SELECT(asOf)} AND s.subject_id = ? ORDER BY s.said_at, s.id`)
    .all(occ.id) as ViewStatement[];
  const links = statements.length
    ? (db
        .prepare(
          `SELECT from_id, to_id, kind FROM statement_links WHERE from_id IN (${statements.map((s) => s.id).join(',')})`,
        )
        .all() as Array<{ from_id: number; to_id: number; kind: string }>)
    : [];
  const tellings = new Map<string, ViewStatement[]>();
  for (const s of statements) tellings.set(s.said_at, [...(tellings.get(s.said_at) ?? []), s]);
  const people = new Map<number, string>();
  const collectives: Array<{ groupId: number; date: string | null }> = [];
  for (const s of statements) {
    for (const [id, name] of [
      [s.subject_id, s.subject],
      [s.object_id, s.object],
    ] as const) {
      if (id === null || name === null) continue;
      const t = (db.prepare('SELECT type FROM entities WHERE id = ?').get(id) as { type: string }).type;
      if (t === 'person' || t === 'group') people.set(id, name);
      if (t === 'group' && s.rank !== 'deprecated') {
        collectives.push({ groupId: id, date: eventDate(date, s.valid_from) });
      }
    }
  }
  addCollectiveMembers(
    people,
    collectives,
    membersOfGroups(
      collectives.map((c) => c.groupId),
      asOf,
      db,
    ),
  );
  const parent = db
    .prepare(
      `SELECT p.parent_id AS id, e.display_name AS title FROM occurrence_parents p JOIN entities e ON e.id = p.parent_id WHERE p.occurrence_id = ?`,
    )
    .get(occ.id);
  const partRows = db
    .prepare(
      `SELECT e.id, e.display_name AS title, e.canonical_name,
              (SELECT COUNT(*) FROM statements s WHERE s.occurrence_id = e.id AND s.retracted_at IS NULL AND s.said_at <= ?) AS statements,
              (SELECT COUNT(*) FROM occurrence_parents c WHERE c.parent_id = e.id) AS parts
         FROM occurrence_parents p JOIN entities e ON e.id = p.occurrence_id
        WHERE p.parent_id = ? AND e.merged_into IS NULL`,
    )
    .all(asOf, occ.id) as Array<{
    id: number;
    title: string;
    canonical_name: string;
    statements: number;
    parts: number;
  }>;
  const partDetails = occurrenceDetails(
    partRows.map((p) => p.id),
    asOf,
    db,
  );
  const parts = partRows
    .map(({ canonical_name, ...p }) => {
      const { people, place, time } = partDetails.get(p.id)!;
      return { ...p, date: ownDate(p.title, canonical_name) ?? time?.from ?? null, time, people, place };
    })
    .sort((a, b) => (a.date ?? '\uffff').localeCompare(b.date ?? '\uffff') || a.id - b.id);
  const valid = statements
    .map((s) => s.valid_from)
    .filter((v): v is string => !!v)
    .sort();
  return {
    view: 'occurrence',
    occurrence: { id: occ.id, title: occ.display_name, date },
    time: valid.length ? { from: valid[0], to: valid[valid.length - 1] } : null,
    place: about.find((s) => s.attribute === 'located_in' && s.rank !== 'deprecated') ?? null,
    fulfills: about.find((s) => s.attribute === 'fulfills' && s.rank !== 'deprecated') ?? null,
    people: [...people].map(([id, name]) => ({ id, name })),
    parent: parent ?? null,
    parts,
    tellings: [...tellings].map(([said_at, rows]) => ({ said_at, statements: rows })),
    links,
  };
}

const PERIOD_ATTRIBUTES = ['lives_in', 'studied_at', 'works_at', 'spouse_of', 'member_of'];

export function viewTimeline(
  input: {
    from?: unknown;
    to?: unknown;
    entity_id?: unknown;
    as_of?: unknown;
    limit?: unknown;
  },
  db: Database.Database = getReadonlyDb(),
): ViewResult {
  const asOf = asOfDay(input.as_of);
  for (const k of ['from', 'to'] as const) {
    const v = input[k];
    if (v !== undefined && (typeof v !== 'string' || !DATE_RE.test(v))) {
      throw new ChronicleInvalidInputError(`${k} must be YYYY, YYYY-MM or YYYY-MM-DD`);
    }
  }
  const from = typeof input.from === 'string' ? lowerBound(input.from) : '0000-01-01';
  const to = typeof input.to === 'string' ? upperBound(input.to) : '9999-12-31';
  const entity = input.entity_id !== undefined ? liveEntity(requireId(input.entity_id, 'entity_id'), db).id : null;
  const limit = Math.min(Math.max(Number(input.limit ?? 300) || 300, 1), 2000);
  const memberships = entity === null ? [] : membershipsOf(entity, asOf, db);
  const aboutEntity = (occurrence: string) =>
    aboutSql([`${entity} IN (s.subject_id, s.object_id)`], memberships, occurrence);
  const inRange = (start: string | null, end: string | null) => {
    if (!start) return false;
    const a = lowerBound(start);
    const b = end ? upperBound(end) : upperBound(start);
    return a <= to && from <= b;
  };

  const occRows = db
    .prepare(
      `SELECT e.id, e.display_name AS title, e.canonical_name, p.parent_id,
              (SELECT MIN(s.valid_from) FROM statements s WHERE s.occurrence_id = e.id AND s.retracted_at IS NULL AND s.said_at <= ?) AS first_valid,
              (SELECT COUNT(*) FROM statements s WHERE s.occurrence_id = e.id AND s.retracted_at IS NULL AND s.said_at <= ?) AS statements,
              (SELECT COUNT(*) FROM occurrence_parents c WHERE c.parent_id = e.id) AS parts
         FROM entities e LEFT JOIN occurrence_parents p ON p.occurrence_id = e.id
        WHERE e.type = 'occurrence' AND e.merged_into IS NULL
          ${entity !== null ? `AND EXISTS (SELECT 1 FROM statements s WHERE s.occurrence_id = e.id AND s.retracted_at IS NULL AND s.said_at <= '${asOf}' AND ${aboutEntity('e')})` : ''}`,
    )
    .all(asOf, asOf) as Array<{
    id: number;
    title: string;
    canonical_name: string;
    parent_id: number | null;
    first_valid: string | null;
    statements: number;
    parts: number;
  }>;
  const occurrences = occRows
    .map((o) => {
      return {
        id: o.id,
        title: o.title,
        date: ownDate(o.title, o.canonical_name) ?? o.first_valid,
        parent_id: o.parent_id,
        statements: o.statements,
        parts: o.parts,
      };
    })
    .filter((o) => (o.statements > 0 || o.parts > 0) && inRange(o.date, null))
    .sort((a, b) => (a.date as string).localeCompare(b.date as string));

  const periods = db
    .prepare(
      `${STATEMENT_SELECT(asOf)} AND s.attribute IN (${PERIOD_ATTRIBUTES.map((a) => `'${a}'`).join(',')})
         AND (s.valid_from IS NOT NULL OR s.valid_to IS NOT NULL)
         ${entity !== null ? `AND s.subject_id = ${entity}` : ''}
       ORDER BY s.valid_from`,
    )
    .all()
    .filter((s) => {
      const v = s as ViewStatement;
      const start = v.valid_from ? lowerBound(v.valid_from) : '0000-01-01';
      return v.rank !== 'deprecated' && start <= to && !endedBy(v, from);
    });

  const unfiled = (
    db
      .prepare(
        `${STATEMENT_SELECT(asOf)} AND s.kind = 'happened' AND s.occurrence_id IS NULL AND s.valid_from IS NOT NULL
         ${entity !== null ? `AND ${aboutEntity('occ')}` : ''}
       ORDER BY s.valid_from`,
      )
      .all() as ViewStatement[]
  ).filter((s) => s.rank !== 'deprecated' && inRange(s.valid_from, s.valid_to));

  const visible = occurrences.slice(0, limit);
  const details = occurrenceDetails(
    visible.map((o) => o.id),
    asOf,
    db,
  );

  return {
    view: 'timeline',
    range: { from: input.from ?? null, to: input.to ?? null },
    occurrences: visible.map((o) => {
      const { people, place, tellings } = details.get(o.id)!;
      return { ...o, people, place, tellings };
    }),
    periods,
    unfiled: unfiled.slice(0, limit),
    truncated: occurrences.length > limit || unfiled.length > limit,
  };
}

export function viewDay(input: { date: unknown }, db: Database.Database = getReadonlyDb()): ViewResult {
  if (typeof input.date !== 'string' || !DAY_RE.test(input.date))
    throw new ChronicleInvalidInputError('date must be YYYY-MM-DD');
  const day = input.date;
  const allFragments = db
    .prepare(
      `SELECT id, conversation_date AS said_at, created_at, raw_text, statement_status, statement_note FROM fragments
        WHERE conversation_date = ? ORDER BY created_at, id`,
    )
    .all(day) as Array<{
    id: number;
    said_at: string;
    created_at: string;
    raw_text: string;
    statement_status: string | null;
    statement_note: string | null;
  }>;
  const replacedBy = new Map(
    (
      db
        .prepare(
          `SELECT v.previous_fragment_id AS previous, v.fragment_id AS next FROM draft_versions v
             JOIN fragments p ON p.id = v.previous_fragment_id JOIN fragments n ON n.id = v.fragment_id
            WHERE p.conversation_date = ? AND n.conversation_date = ?`,
        )
        .all(day, day) as Array<{ previous: number; next: number }>
    ).map((r) => [r.previous, r.next]),
  );
  const shownFragmentId = (id: number): number => {
    let current = id;
    for (let next = replacedBy.get(current); next !== undefined; next = replacedBy.get(current)) current = next;
    return current;
  };
  const fragments = allFragments.filter((f) => !replacedBy.has(f.id));
  const statements = allFragments.length
    ? (db
        .prepare(
          `${STATEMENT_SELECT('9999-12-31')} AND s.fragment_id IN (${allFragments.map((f) => f.id).join(',')}) ORDER BY s.id`,
        )
        .all() as ViewStatement[])
    : [];
  const neighbour = (cmp: '<' | '>', order: 'DESC' | 'ASC') =>
    (
      db
        .prepare(
          `SELECT conversation_date AS d FROM fragments WHERE conversation_date ${cmp} ? ORDER BY conversation_date ${order} LIMIT 1`,
        )
        .get(day) as { d: string } | undefined
    )?.d ?? null;
  const occurrenceIds = [...new Set(statements.map((s) => s.occurrence_id).filter((x): x is number => x !== null))];
  const occurrences = occurrenceIds.length
    ? db.prepare(`SELECT id, display_name AS title FROM entities WHERE id IN (${occurrenceIds.join(',')})`).all()
    : [];
  return {
    view: 'day',
    date: day,
    previous: neighbour('<', 'DESC'),
    next: neighbour('>', 'ASC'),
    fragments: fragments.map((f) => {
      const draft = draftVersionForFragment(db, f.id);
      const total = draft ? (latestDraftVersion(db, draft.document_key)?.version ?? draft.version) : 1;
      return {
        ...f,
        version: total > 1 ? { version: draft!.version, total } : null,
        statements: statements.filter((s) => shownFragmentId(s.fragment_id) === f.id),
      };
    }),
    occurrences,
  };
}

function parseFilter(raw: string | undefined): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(raw || '{}');
  } catch {
    throw new ChronicleInvalidInputError('argument must be a JSON object');
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v))
    throw new ChronicleInvalidInputError('argument must be a JSON object');
  return v as Record<string, unknown>;
}

export const VIEW_QUERY_OPS: Record<string, (argv: string[]) => ViewResult> = {
  'view-profile': (argv) => viewProfile(parseFilter(argv[0]) as Parameters<typeof viewProfile>[0]),
  'view-profile-section': (argv) =>
    viewProfileSection(parseFilter(argv[0]) as Parameters<typeof viewProfileSection>[0]),
  'view-kinship': (argv) => viewKinship(parseFilter(argv[0]) as Parameters<typeof viewKinship>[0]),
  'view-occurrence': (argv) => viewOccurrence(parseFilter(argv[0]) as Parameters<typeof viewOccurrence>[0]),
  'view-timeline': (argv) => viewTimeline(parseFilter(argv[0])),
  'view-day': (argv) => viewDay(parseFilter(argv[0]) as Parameters<typeof viewDay>[0]),
};
