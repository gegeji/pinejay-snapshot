import Database from 'better-sqlite3';
import fs from 'node:fs';

import { normalizeHan } from '../db/han-normalize.js';
import { parseStringArray } from '../db/helpers.js';
import { viewProfile, type kinshipTo, type ProfileAttribute, type ViewStatement } from '../db/views.js';

const FACTS_BYTE_CAP = 2048;
const ATTRIBUTES_PER_ENTITY = 6;
const RECENT_VIEWS_PER_ENTITY = 3;
const RECENT_OCCURRENCES_PER_ENTITY = 2;
const MIN_NAME_LENGTH = 2;

export interface GroundingResult {
  payload: string;
  entityIds: number[];
}

interface EntityCard {
  id: number;
  type: string;
  canonical_name: string;
  display_name: string;
  matched: string;
  ambiguous?: boolean;
  aliases?: string[];
  attributes?: Array<{ key: string; label: string; values: string[]; conflict: boolean }>;
  gender?: { value: string; source: string; statement_ids: number[] } | null;
  kinship?: ReturnType<typeof kinshipTo>;
  recent_views?: Array<{ content: string; said_at: string; holder_id: number | null; holder: string | null }>;
  recent_occurrences?: Array<{ title: string; date: string | null }>;
}

export function runGroundingGate(messageText: string, chronicleDbPath: string): GroundingResult {
  if (!messageText || !messageText.trim()) return emptyResult();
  if (!fs.existsSync(chronicleDbPath)) return emptyResult();

  let db: Database.Database | null = null;
  try {
    db = new Database(chronicleDbPath, { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 2000');

    const mentions = findNamedEntities(db, messageText);
    const cards: EntityCard[] = [];
    const seen = new Set<number>();
    for (const mention of mentions) {
      const ambiguous = mention.entityIds.length > 1;
      for (const id of mention.entityIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        const card = buildEntityCard(db, id, mention.text);
        if (card) cards.push(ambiguous ? { ...card, ambiguous: true } : card);
      }
    }

    const negatedNames = matchNegatedNames(db, messageText);
    return wrapGroundedFacts(cards, negatedNames);
  } catch (err) {
    console.error('[grounding] runGroundingGate failed:', err);
    return emptyResult();
  } finally {
    if (db) db.close();
  }
}

function emptyResult(): GroundingResult {
  return { payload: '<grounded_facts/>', entityIds: [] };
}

function foldName(text: string): string {
  return normalizeHan(text)
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/ (?![a-z0-9])|(?<![a-z0-9]) /g, '');
}

function stripDisplaySuffix(name: string): string {
  return name.replace(/[（(［[].*$/, '').trim();
}

const LATIN_OR_DIGIT = /[a-z0-9]/;

function findNamedEntities(db: Database.Database, messageText: string): Array<{ text: string; entityIds: number[] }> {
  const rows = db
    .prepare(
      `SELECT id, canonical_name, display_name, aliases FROM entities
       WHERE merged_into IS NULL AND type != 'occurrence' ORDER BY id`,
    )
    .all() as Array<{ id: number; canonical_name: string; display_name: string; aliases: string | null }>;

  const byName = new Map<string, Set<number>>();
  for (const row of rows) {
    const names = [row.canonical_name, stripDisplaySuffix(row.display_name ?? ''), ...parseStringArray(row.aliases)];
    for (const raw of names) {
      if (!raw) continue;
      const folded = foldName(raw);
      for (const name of new Set([folded, folded.replace(/ /g, '')])) {
        if ([...name].length < MIN_NAME_LENGTH) continue;
        let ids = byName.get(name);
        if (!ids) byName.set(name, (ids = new Set()));
        ids.add(row.id);
      }
    }
  }
  if (byName.size === 0) return [];
  const names = [...byName.keys()].sort((a, b) => b.length - a.length);

  const haystack = foldName(messageText);
  const mentions = new Map<string, number[]>();
  let i = 0;
  while (i < haystack.length) {
    const hit = names.find((name) => haystack.startsWith(name, i) && latinBoundaryOk(haystack, i, name));
    if (!hit) {
      i += 1;
      continue;
    }
    if (!mentions.has(hit)) mentions.set(hit, [...byName.get(hit)!]);
    i += hit.length;
  }
  return [...mentions].map(([text, entityIds]) => ({ text, entityIds }));
}

function latinBoundaryOk(haystack: string, start: number, name: string): boolean {
  const end = start + name.length;
  if (LATIN_OR_DIGIT.test(name[0]) && start > 0 && LATIN_OR_DIGIT.test(haystack[start - 1])) return false;
  if (LATIN_OR_DIGIT.test(name[name.length - 1]) && end < haystack.length && LATIN_OR_DIGIT.test(haystack[end]))
    return false;
  return true;
}

function buildEntityCard(db: Database.Database, id: number, matched: string): EntityCard | null {
  const row = db
    .prepare(
      `SELECT id, type, canonical_name, display_name, aliases FROM entities WHERE id = ? AND merged_into IS NULL`,
    )
    .get(id) as
    | {
        id: number;
        type: string;
        canonical_name: string;
        display_name: string;
        aliases: string | null;
      }
    | undefined;
  if (!row) return null;

  const profile = viewProfile({ entity_id: id, limit: RECENT_VIEWS_PER_ENTITY }, db);
  const attributes = (profile.attributes as ProfileAttribute[])
    .filter((a) => a.current.length > 0)
    .slice(0, ATTRIBUTES_PER_ENTITY)
    .map((a) => ({
      key: a.key,
      label: a.label,
      values: a.current.map((s) => s.object ?? s.value ?? s.content),
      conflict: a.conflict,
    }));
  const recentViews = (profile.views as ViewStatement[]).map((s) => ({
    content: s.content,
    said_at: s.said_at,
    holder_id: s.holder_id,
    holder: s.holder,
  }));
  const recentOccurrences = (
    profile.occurrences as Array<{
      title: string;
      date: string | null;
    }>
  )
    .slice(0, RECENT_OCCURRENCES_PER_ENTITY)
    .map((o) => ({ title: o.title, date: o.date }));

  return {
    id: row.id,
    type: row.type,
    canonical_name: row.canonical_name,
    display_name: row.display_name,
    matched,
    aliases: parseStringArray(row.aliases),
    attributes,
    gender: profile.gender as EntityCard['gender'],
    kinship: profile.kinship as EntityCard['kinship'],
    recent_views: recentViews,
    recent_occurrences: recentOccurrences,
  };
}

function matchNegatedNames(db: Database.Database, messageText: string): string[] {
  let rows: Array<{ name: string; variants: string | null }>;
  try {
    rows = db.prepare(`SELECT name, variants FROM entity_negations WHERE removed_at IS NULL`).all() as typeof rows;
  } catch {
    return [];
  }
  if (rows.length === 0) return [];
  const haystack = messageText.replace(/\s+/g, '');
  const hits = new Set<string>();
  for (const r of rows) {
    const candidates = [r.name, ...parseStringArray(r.variants)];
    for (const c of candidates) {
      const needle = c.trim().replace(/\s+/g, '');
      if (needle && haystack.includes(needle)) {
        hits.add(r.name);
        break;
      }
    }
  }
  return [...hits];
}

function wrapGroundedFacts(cards: EntityCard[], negatedNames: string[]): GroundingResult {
  if (cards.length === 0 && negatedNames.length === 0) return emptyResult();

  const negationNote =
    negatedNames.length > 0
      ? ` Names in negated_names were confirmed by the user to be voice-recognition errors, not real ` +
        `entities: never create or merge an entity for them; refer to the person generically.`
      : '';
  const note = (truncated: boolean) =>
    `(System note: these entities are listed only because one of their names appears literally in ` +
    `the current message ("matched"). A match can still be a coincidental ordinary word or a ` +
    `voice-recognition error; "ambiguous":true means the text names several entities. Pronouns, ` +
    `kinship words and unnamed people are NOT resolved here: resolve them from the conversation, ` +
    `query chronicle_query, or ask the user. Never guess a person.` +
    (truncated ? ` The list was cut for length; query chronicle_query for anyone named but missing.` : '') +
    `${negationNote})`;

  const renderFacts = (entries: EntityCard[]) =>
    `<grounded_facts>` +
    JSON.stringify(
      negatedNames.length > 0 ? { entities: entries, negated_names: negatedNames } : { entities: entries },
    ) +
    `</grounded_facts>`;
  const fits = (entries: EntityCard[]) => Buffer.byteLength(renderFacts(entries), 'utf8') <= FACTS_BYTE_CAP;

  const identity = ({ recent_views: _v, recent_occurrences: _o, attributes: _a, ...rest }: EntityCard): EntityCard =>
    rest;
  const minimal = (c: EntityCard): EntityCard => ({
    id: c.id,
    type: c.type,
    canonical_name: c.canonical_name,
    display_name: c.display_name,
    matched: c.matched,
    ...(c.ambiguous ? { ambiguous: true } : {}),
  });

  const entries = cards.map(minimal);
  let truncated = false;
  while (!fits(entries) && entries.length > 0) {
    entries.pop();
    truncated = true;
  }
  if (!fits(entries)) return emptyResult();

  for (const raise of [identity, (c: EntityCard) => c]) {
    for (let i = 0; i < entries.length; i++) {
      const previous = entries[i];
      entries[i] = raise(cards[i]);
      if (!fits(entries)) entries[i] = previous;
    }
  }
  return { payload: renderFacts(entries) + `\n\n` + note(truncated), entityIds: entries.map((c) => c.id) };
}
