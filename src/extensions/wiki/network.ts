import { pageEntitiesView, type EntityLookup } from './page-entities.js';
import type Database from 'better-sqlite3';

import type {
  WikiMentionView,
  WikiNeighborView,
  WikiNetworkLink,
  WikiNetworkResponse,
  WikiPageSidebar,
} from '../../shared/contracts/shared/wiki-wire.js';

export const NEIGHBORHOOD_MAX = 10;

export interface ConversationResolver {
  topic(agentGroupId: string): string;
  stored(location: { agentGroupId: string; sessionId: string }): boolean;
}

interface Basis {
  kind: string | null;
  agentGroupId: string | null;
  sessionId: string | null;
  messageId: string | null;
  at: string | null;
  snapshotId: string | null;
}

function parseBasis(causeRef: string): Basis {
  try {
    const value = JSON.parse(causeRef) as Record<string, unknown>;
    const field = (key: string) => (typeof value[key] === 'string' ? (value[key] as string) : null);
    return {
      kind: field('kind'),
      agentGroupId: field('agentGroupId'),
      sessionId: field('sessionId'),
      messageId: field('messageId'),
      at: field('at'),
      snapshotId: field('snapshotId'),
    };
  } catch {
    return { kind: null, agentGroupId: null, sessionId: null, messageId: null, at: null, snapshotId: null };
  }
}

interface ChangeRow {
  id: string;
  page_id: string;
  at: string;
  summary: string;
  cause: 'discussion' | 'create' | 'backfill';
  section_id: string | null;
  cause_ref: string;
}

function talkKey(row: ChangeRow, basis: Basis): string {
  return basis.sessionId && basis.messageId ? `${basis.sessionId}\n${basis.messageId}` : `change\n${row.id}`;
}

function talkChanges(db: Database.Database, pageId?: string): ChangeRow[] {
  return db
    .prepare(
      `SELECT c.id, c.page_id, c.at, c.summary, c.cause, c.section_id, c.cause_ref FROM changes c
       JOIN pages p ON p.id = c.page_id AND p.status = 'active'
       WHERE c.cause IN ('discussion', 'create', 'backfill') ${pageId ? 'AND c.page_id = ?' : ''}
       ORDER BY c.at, c.id`,
    )
    .all(...(pageId ? [pageId] : [])) as ChangeRow[];
}

export function talkCounts(db: Database.Database): Map<string, number> {
  const keys = new Map<string, Set<string>>();
  for (const row of talkChanges(db)) {
    const set = keys.get(row.page_id) ?? new Set<string>();
    set.add(talkKey(row, parseBasis(row.cause_ref)));
    keys.set(row.page_id, set);
  }
  return new Map([...keys].map(([pageId, set]) => [pageId, set.size]));
}

function networkLinks(db: Database.Database): WikiNetworkLink[] {
  const rows = db
    .prepare(
      `SELECT r.page_id AS a, r.related_page_id AS b, r.reason FROM related r
       JOIN pages pa ON pa.id = r.page_id AND pa.status = 'active'
       JOIN pages pb ON pb.id = r.related_page_id AND pb.status = 'active'
       ORDER BY r.page_id, r.related_page_id`,
    )
    .all() as { a: string; b: string; reason: string }[];
  const seen = new Set<string>();
  const links: WikiNetworkLink[] = [];
  for (const row of rows) {
    if (row.a === row.b) continue;
    const key = row.a < row.b ? `${row.a}\n${row.b}` : `${row.b}\n${row.a}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ a: row.a, b: row.b, reason: row.reason });
  }
  return links;
}

export function wikiNetwork(db: Database.Database): WikiNetworkResponse {
  const talked = talkCounts(db);
  const pages = (
    db
      .prepare(`SELECT id, title, updated_at FROM pages WHERE status = 'active' ORDER BY updated_at DESC, id`)
      .all() as { id: string; title: string; updated_at: string }[]
  ).map((row) => ({ id: row.id, title: row.title, updatedAt: row.updated_at, talked: talked.get(row.id) ?? 0 }));
  return { pages, links: networkLinks(db) };
}

interface PageCitation {
  kind: string;
  locator: Record<string, unknown>;
}

function pageCitations(db: Database.Database, pageId: string): Map<string, PageCitation> {
  const citations = new Map<string, PageCitation>();
  for (const row of db.prepare('SELECT id, kind, locator FROM citations WHERE page_id = ?').all(pageId) as {
    id: string;
    kind: string;
    locator: string;
  }[]) {
    try {
      const locator = JSON.parse(row.locator) as unknown;
      if (locator && typeof locator === 'object') {
        citations.set(row.id, { kind: row.kind, locator: locator as Record<string, unknown> });
      }
    } catch {}
  }
  return citations;
}

function locatorText(locator: Record<string, unknown>, key: string): string | null {
  return typeof locator[key] === 'string' && locator[key] ? (locator[key] as string) : null;
}

interface ConversationLink {
  sessionId: string;
  messageId: string;
}

interface CitedPlaces {
  channels: string[];
  books: string[];
  conversation: ConversationLink | null;
  earliestAt: string | null;
  earliestConversation: ConversationLink | null;
  snapshot: { snapshotId: string } | null;
}

function citedPlaces(
  db: Database.Database,
  citations: ReadonlyMap<string, PageCitation>,
  changeIds: readonly string[],
  resolver: ConversationResolver,
  moreCitationIds: readonly string[] = [],
): CitedPlaces {
  const places: CitedPlaces = {
    channels: [],
    books: [],
    conversation: null,
    earliestAt: null,
    earliestConversation: null,
    snapshot: null,
  };
  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (id: unknown) => {
    if (typeof id !== 'string' || seen.has(id)) return;
    seen.add(id);
    ordered.push(id);
  };
  const read = db.prepare('SELECT content FROM block_versions WHERE change_id = ? ORDER BY rowid');
  for (const changeId of changeIds) {
    for (const { content } of read.all(changeId) as { content: string }[]) {
      let segments: unknown;
      try {
        segments = JSON.parse(content);
      } catch {
        continue;
      }
      if (!Array.isArray(segments)) continue;
      for (const segment of segments as { c?: unknown }[]) add(segment?.c);
    }
  }
  moreCitationIds.forEach(add);
  let earliestStoredAt: string | null = null;
  for (const id of ordered) {
    const citation = citations.get(id);
    if (!citation) continue;
    const text = (key: string) => locatorText(citation.locator, key);
    if (citation.kind === 'conversation') {
      const agentGroupId = text('agentGroupId');
      const channel = agentGroupId ? resolver.topic(agentGroupId) : text('topic');
      if (channel && !places.channels.includes(channel)) places.channels.push(channel);
      const sessionId = text('sessionId');
      const messageId = text('anchorMessageId');
      const at = text('at');
      if (at && (!places.earliestAt || at < places.earliestAt)) places.earliestAt = at;
      const link =
        agentGroupId && sessionId && messageId && resolver.stored({ agentGroupId, sessionId })
          ? { sessionId, messageId }
          : null;
      if (!link) continue;
      places.conversation ??= link;
      if (at && (!earliestStoredAt || at < earliestStoredAt)) {
        earliestStoredAt = at;
        places.earliestConversation = link;
      }
    } else if (citation.kind === 'external') {
      const channel = text('channel') ?? 'Lody';
      if (!places.channels.includes(channel)) places.channels.push(channel);
      const at = text('at');
      if (at && (!places.earliestAt || at < places.earliestAt)) places.earliestAt = at;
      const snapshotId = text('snapshotId');
      if (snapshotId) places.snapshot ??= { snapshotId };
    } else if (citation.kind === 'library') {
      const book = text('bookTitle') ?? text('book');
      if (book && !places.books.includes(book)) places.books.push(book);
    }
  }
  return places;
}

interface BackfillQuestions {
  texts: string[];
  citationIds: string[];
}

function backfillQuestionsByTalk(
  db: Database.Database,
  pageId: string,
  citations: ReadonlyMap<string, PageCitation>,
  talks: ReadonlyMap<string, { backfill: boolean; basis: Basis }>,
): Map<string, BackfillQuestions> {
  const result = new Map<string, BackfillQuestions>();
  const epochOf = db.prepare('SELECT epoch FROM backfill_segments WHERE session_id = ? AND first_message_id = ?');
  const segments: { key: string; sessionId: string; epoch: number | null }[] = [];
  for (const [key, talk] of talks) {
    if (!talk.backfill || !talk.basis.sessionId || !talk.basis.messageId) continue;
    const row = epochOf.get(talk.basis.sessionId, talk.basis.messageId) as { epoch: number } | undefined;
    segments.push({ key, sessionId: talk.basis.sessionId, epoch: row ? row.epoch : null });
  }
  if (segments.length === 0) return result;
  const questions = db
    .prepare(
      `SELECT question, citation_ids FROM questions WHERE page_id = ? AND origin = 'backfill'
       ORDER BY asked_on, created_at, id`,
    )
    .all(pageId) as { question: string; citation_ids: string }[];
  for (const question of questions) {
    let ids: unknown;
    try {
      ids = JSON.parse(question.citation_ids);
    } catch {
      continue;
    }
    if (!Array.isArray(ids)) continue;
    const citationIds = ids.filter((id): id is string => typeof id === 'string');
    let key: string | undefined;
    for (const id of citationIds) {
      const citation = citations.get(id);
      if (citation?.kind !== 'conversation') continue;
      const sessionId = locatorText(citation.locator, 'sessionId');
      const epoch = citation.locator.epoch;
      key = segments.find(
        (segment) => segment.sessionId === sessionId && (segment.epoch === null || segment.epoch === epoch),
      )?.key;
      if (key) break;
    }
    if (!key) continue;
    const entry = result.get(key) ?? { texts: [], citationIds: [] };
    if (!entry.texts.includes(question.question)) entry.texts.push(question.question);
    entry.citationIds.push(...citationIds);
    result.set(key, entry);
  }
  return result;
}

export function pageMentions(db: Database.Database, pageId: string, resolver: ConversationResolver): WikiMentionView[] {
  const groups = new Map<
    string,
    {
      at: string;
      basis: Basis;
      backfill: boolean;
      changeIds: string[];
      discussion: string[];
      created: string | null;
    }
  >();
  for (const row of talkChanges(db, pageId)) {
    const basis = parseBasis(row.cause_ref);
    const key = talkKey(row, basis);
    const backfill = row.cause === 'backfill';
    const at = backfill && basis.at ? basis.at : row.at;
    const group = groups.get(key) ?? { at, basis, backfill, changeIds: [], discussion: [], created: null };
    group.changeIds.push(row.id);
    if (row.cause === 'create' || (row.cause === 'backfill' && row.section_id === null)) group.created = row.summary;
    else if (!group.discussion.includes(row.summary)) group.discussion.push(row.summary);
    groups.set(key, group);
  }
  const citations = pageCitations(db, pageId);
  const asked = backfillQuestionsByTalk(db, pageId, citations, groups);
  return [...groups]
    .map(([key, group]): WikiMentionView => {
      const { agentGroupId, sessionId, messageId } = group.basis;
      const questions = group.backfill ? (asked.get(key) ?? { texts: [], citationIds: [] }) : null;
      const cited = citedPlaces(db, citations, group.changeIds, resolver, questions?.citationIds);
      const fallback = cited.channels.length === 0 && cited.books.length === 0;
      if (group.basis.kind === 'external') {
        return {
          at: group.at,
          channels: cited.channels.length > 0 ? cited.channels : ['Lody'],
          books: cited.books,
          summaries: group.discussion.length > 0 ? group.discussion : group.created ? [group.created] : [],
          conversation: null,
          snapshot: cited.snapshot ?? (group.basis.snapshotId ? { snapshotId: group.basis.snapshotId } : null),
        };
      }
      return {
        at: questions ? (cited.earliestAt ?? group.at) : group.at,
        channels: fallback ? (agentGroupId ? [resolver.topic(agentGroupId)] : []) : cited.channels,
        books: cited.books,
        summaries: questions
          ? questions.texts
          : group.discussion.length > 0
            ? group.discussion
            : group.created
              ? [group.created]
              : [],
        conversation:
          (questions ? cited.earliestConversation : cited.conversation) ??
          (fallback && agentGroupId && sessionId && messageId && resolver.stored({ agentGroupId, sessionId })
            ? { sessionId, messageId }
            : null),
      };
    })
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

export function pageNeighborhood(
  db: Database.Database,
  pageId: string,
  network: WikiNetworkResponse = wikiNetwork(db),
): WikiNeighborView[] {
  const pages = new Map(network.pages.map((page) => [page.id, page]));
  const own = new Map(
    (
      db.prepare('SELECT related_page_id AS id, reason FROM related WHERE page_id = ?').all(pageId) as {
        id: string;
        reason: string;
      }[]
    ).map((row) => [row.id, row.reason]),
  );
  const adjacent = new Map<string, Map<string, string>>();
  for (const link of network.links) {
    for (const [from, to] of [
      [link.a, link.b],
      [link.b, link.a],
    ] as const) {
      const map = adjacent.get(from) ?? new Map<string, string>();
      map.set(to, link.reason);
      adjacent.set(from, map);
    }
  }
  const rank = (a: string, b: string) => {
    const pa = pages.get(a)!;
    const pb = pages.get(b)!;
    return pb.talked - pa.talked || pa.title.localeCompare(pb.title) || (a < b ? -1 : 1);
  };
  const first = [...(adjacent.get(pageId)?.keys() ?? [])].filter((id) => pages.has(id)).sort(rank);
  const nodes: WikiNeighborView[] = [];
  for (const id of first.slice(0, NEIGHBORHOOD_MAX - 1)) {
    const page = pages.get(id)!;
    nodes.push({
      pageId: id,
      title: page.title,
      talked: page.talked,
      level: 1,
      via: null,
      reason: own.get(id) ?? adjacent.get(pageId)!.get(id)!,
    });
  }
  const placed = new Set([pageId, ...nodes.map((node) => node.pageId)]);
  for (const parent of nodes.filter((node) => node.level === 1)) {
    if (nodes.length >= NEIGHBORHOOD_MAX - 1) break;
    const second = [...(adjacent.get(parent.pageId)?.keys() ?? [])]
      .filter((id) => pages.has(id) && !placed.has(id))
      .sort(rank);
    for (const id of second) {
      if (nodes.length >= NEIGHBORHOOD_MAX - 1) break;
      const page = pages.get(id)!;
      placed.add(id);
      nodes.push({
        pageId: id,
        title: page.title,
        talked: page.talked,
        level: 2,
        via: parent.pageId,
        reason: adjacent.get(parent.pageId)!.get(id)!,
      });
    }
  }
  return nodes;
}

export function pageSidebar(
  db: Database.Database,
  pageId: string,
  resolver: ConversationResolver,
  entities: EntityLookup | null = null,
): WikiPageSidebar {
  const network = wikiNetwork(db);
  const mentions = pageMentions(db, pageId, resolver);
  return {
    talked: mentions.length,
    mentions,
    neighborhood: pageNeighborhood(db, pageId, network),
    entities: pageEntitiesView(db, pageId, entities),
  };
}
