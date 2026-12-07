import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';

import type {
  WikiCitationKind,
  WikiCitationSummary,
  WikiPageListItem,
  WikiPageView,
  WikiSegmentView,
} from '../../shared/contracts/shared/wiki-wire.js';
import type { ConversationTurn } from './conversations.js';

export type Segment = { readonly t: string } | { readonly c: string };

export interface SentenceInput {
  readonly text: string;
  readonly citations: readonly string[];
}

export interface WriteBasis {
  readonly kind: 'agreed' | 'requested' | 'backfill' | 'suggestion' | 'external' | 'chronicle';
  readonly agentGroupId: string;
  readonly sessionId: string;
  readonly messageId: string;
  readonly text: string;
  readonly at: string;
  readonly taskId?: string;
  readonly supplement?: boolean;
  readonly suggestionId?: string;
  readonly acceptedBy?: string;
  readonly ingestId?: string;
  readonly snapshotId?: string;
  readonly segmentKey?: string;
}

export class WikiInputError extends Error {
  constructor(
    readonly code:
      | 'invalid'
      | 'page-not-found'
      | 'section-not-found'
      | 'citation-not-found'
      | 'question-not-found'
      | 'foreign-citation'
      | 'unsourced-sentence'
      | 'stale-version'
      | 'hand-edited'
      | 'page-exists'
      | 'source-not-found'
      | 'basis-required'
      | 'basis-rejected'
      | 'unsupported-sentence'
      | 'citation-check-unavailable'
      | 'suggestion-not-found'
      | 'suggestion-state'
      | 'suggestions-off'
      | 'suggestions-busy'
      | 'url-refused'
      | 'fetch-failed'
      | 'request-reused'
      | 'request-turn',
    message: string,
  ) {
    super(message);
  }
}

const MAX_TEXT = 2000;
const MAX_TITLE = 120;
const MAX_PARAGRAPHS = 12;
const MAX_SENTENCES = 12;

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function requireText(value: unknown, field: string, max = MAX_TEXT): string {
  if (typeof value !== 'string' || !value.trim()) throw new WikiInputError('invalid', `${field} is required`);
  const text = value.trim();
  if (text.length > max) throw new WikiInputError('invalid', `${field} is longer than ${max} characters`);
  return text;
}

interface PageRow {
  id: string;
  title: string;
  subtitle: string | null;
  status: 'active' | 'deleted';
  origin: string;
  backfilled: number;
  version: number;
  next_citation_number: number;
  created_at: string;
  updated_at: string;
}

export interface SectionRow {
  id: string;
  page_id: string;
  position: number;
  heading: string | null;
  version: number;
}

export interface BlockRow {
  id: string;
  section_id: string;
  position: number;
  content: string;
  hand_edited: number;
  version: number;
}

export interface CitationRow {
  id: string;
  page_id: string;
  number: number;
  kind: WikiCitationKind;
  title: string;
  locator: string;
  quoted: string;
  status: 'valid' | 'changed' | 'missing';
  created_by: string;
  created_at: string;
}

export function activePage(db: Database.Database, pageId: unknown): PageRow {
  const row =
    typeof pageId === 'string'
      ? (db.prepare(`SELECT * FROM pages WHERE id = ? AND status = 'active'`).get(pageId) as PageRow | undefined)
      : undefined;
  if (!row) throw new WikiInputError('page-not-found', `No page ${String(pageId)}`);
  return row;
}

export function parseSegments(content: string): Segment[] {
  try {
    const value = JSON.parse(content) as unknown;
    return Array.isArray(value) ? (value as Segment[]) : [];
  } catch {
    return [];
  }
}

export function citationsById(db: Database.Database, pageId: string): Map<string, CitationRow> {
  return new Map(
    (db.prepare('SELECT * FROM citations WHERE page_id = ?').all(pageId) as CitationRow[]).map((row) => [row.id, row]),
  );
}

export function sectionText(heading: string | null, blocks: Segment[][], numbers: Map<string, CitationRow>): string {
  const lines = blocks.map((segments) =>
    segments.map((segment) => ('t' in segment ? segment.t : `[${numbers.get(segment.c)?.number ?? '?'}]`)).join(''),
  );
  return [heading ?? '', ...lines].filter(Boolean).join('\n\n');
}

function recordChange(
  db: Database.Database,
  input: {
    pageId: string;
    sectionId: string | null;
    summary: string;
    cause: 'discussion' | 'create';
    basis: WriteBasis;
    before: string | null;
    after: string | null;
    snapshots?: { before: SectionSnapshot | null; after: SectionSnapshot | null };
    at: string;
  },
): string {
  const id = newId('chg');
  db.prepare(
    `INSERT INTO changes (id, page_id, section_id, at, summary, cause, cause_ref, before_text, after_text, before_blocks, after_blocks)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.pageId,
    input.sectionId,
    input.at,
    input.summary,
    input.basis.kind === 'backfill' ? 'backfill' : input.basis.kind === 'suggestion' ? 'suggestion' : input.cause,
    JSON.stringify(input.basis),
    input.before,
    input.after,
    input.snapshots ? JSON.stringify(input.snapshots.before) : null,
    input.snapshots ? JSON.stringify(input.snapshots.after) : null,
  );
  return id;
}

export interface SectionSnapshot {
  readonly heading: string | null;
  readonly blocks: readonly (readonly Segment[])[];
}

export function touchPage(db: Database.Database, pageId: string, at: string): void {
  db.prepare('UPDATE pages SET version = version + 1, updated_at = ? WHERE id = ?').run(at, pageId);
}

export function createPage(
  db: Database.Database,
  input: { title: unknown; subtitle?: unknown; basis: WriteBasis },
  now: Date,
): { pageId: string; version: number } {
  const title = requireText(input.title, 'title', MAX_TITLE);
  const subtitle =
    input.subtitle === undefined || input.subtitle === null || input.subtitle === ''
      ? null
      : requireText(input.subtitle, 'subtitle', MAX_TITLE);
  const at = now.toISOString();
  return db.transaction(() => {
    const existing = db.prepare(`SELECT id FROM pages WHERE title = ? AND status = 'active'`).get(title) as
      { id: string } | undefined;
    if (existing) throw new WikiInputError('page-exists', `A page titled ${title} exists: ${existing.id}`);
    const pageId = newId('pg');
    db.prepare(
      `INSERT INTO pages (id, title, subtitle, origin, backfilled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      pageId,
      title,
      subtitle,
      input.basis.kind === 'external' ? 'requested' : input.basis.kind,
      input.basis.kind === 'backfill' ? 1 : 0,
      at,
      at,
    );
    recordChange(db, {
      pageId,
      sectionId: null,
      summary: title,
      cause: 'create',
      basis: input.basis,
      before: null,
      after: null,
      at,
    });
    return { pageId, version: 1 };
  })();
}

export function insertCitation(
  db: Database.Database,
  input: {
    pageId: string;
    kind: WikiCitationKind;
    title: string;
    locator: Record<string, unknown>;
    quoted: string;
    createdBy: string;
    basis: Pick<WriteBasis, 'messageId'>;
  },
  now: Date,
): { citationId: string; number: number } {
  return db.transaction(() => {
    const page = activePage(db, input.pageId);
    const citationId = newId('cit');
    const number = page.next_citation_number;
    db.prepare(
      `INSERT INTO citations (id, page_id, number, kind, title, locator, quoted, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      citationId,
      page.id,
      number,
      input.kind,
      input.title,
      JSON.stringify({ ...input.locator, basis: input.basis.messageId }),
      input.quoted,
      input.createdBy,
      now.toISOString(),
    );
    db.prepare('UPDATE pages SET next_citation_number = next_citation_number + 1 WHERE id = ?').run(page.id);
    return { citationId, number };
  })();
}

function paragraphSegments(
  paragraph: unknown,
  pageId: string,
  citations: Map<string, CitationRow>,
  db: Database.Database,
): Segment[] {
  if (!Array.isArray(paragraph) || paragraph.length === 0 || paragraph.length > MAX_SENTENCES) {
    throw new WikiInputError('invalid', `A paragraph is a list of 1 to ${MAX_SENTENCES} sentences`);
  }
  const segments: Segment[] = [];
  for (const raw of paragraph as SentenceInput[]) {
    const text = requireText(raw?.text, 'sentence text');
    const ids = Array.isArray(raw?.citations) ? raw.citations : [];
    if (ids.length === 0) {
      throw new WikiInputError(
        'unsourced-sentence',
        `Sentence without a citation: "${text.slice(0, 60)}". Cite its source, or register an unsourced citation for general knowledge.`,
      );
    }
    if (segments.length > 0) {
      const previous = segments[segments.length - 1]!;
      if ('c' in previous && /^[A-Za-z0-9]/.test(text)) segments.push({ t: ' ' });
    }
    segments.push({ t: text });
    for (const id of new Set(ids)) {
      if (typeof id !== 'string') throw new WikiInputError('invalid', 'Citation ids are strings');
      const citation = citations.get(id);
      if (!citation) {
        const elsewhere = db.prepare('SELECT page_id FROM citations WHERE id = ?').get(id) as
          { page_id: string } | undefined;
        throw elsewhere
          ? new WikiInputError('foreign-citation', `Citation ${id} belongs to another page; register it for ${pageId}`)
          : new WikiInputError('citation-not-found', `No citation ${id}`);
      }
      segments.push({ c: id });
    }
  }
  return segments;
}

export function sectionSentences(
  db: Database.Database,
  pageId: unknown,
  paragraphs: unknown,
): { text: string; citations: CitationRow[] }[] {
  if (!Array.isArray(paragraphs) || paragraphs.length === 0 || paragraphs.length > MAX_PARAGRAPHS) {
    throw new WikiInputError('invalid', `paragraphs is a list of 1 to ${MAX_PARAGRAPHS} paragraphs`);
  }
  const page = activePage(db, pageId);
  const citations = citationsById(db, page.id);
  const sentences: { text: string; citations: CitationRow[] }[] = [];
  for (const paragraph of paragraphs as unknown[]) {
    paragraphSegments(paragraph, page.id, citations, db);
    for (const raw of paragraph as SentenceInput[]) {
      sentences.push({ text: raw.text.trim(), citations: [...new Set(raw.citations)].map((id) => citations.get(id)!) });
    }
  }
  return sentences;
}

export interface WriteSectionInput {
  pageId: unknown;
  sectionId?: unknown;
  baseVersion: unknown;
  heading: unknown;
  paragraphs: unknown;
  summary: unknown;
  basis: WriteBasis;
}

export function previewSectionRewrite(
  db: Database.Database,
  input: { pageId: unknown; sectionId: unknown; baseVersion: unknown; heading: unknown; paragraphs: unknown },
): { sectionId: string; heading: string | null; before: string; after: string } {
  const heading =
    input.heading === null || input.heading === undefined ? null : requireText(input.heading, 'heading', 60);
  if (!Array.isArray(input.paragraphs) || input.paragraphs.length === 0 || input.paragraphs.length > MAX_PARAGRAPHS) {
    throw new WikiInputError('invalid', `paragraphs is a list of 1 to ${MAX_PARAGRAPHS} paragraphs`);
  }
  if (typeof input.baseVersion !== 'number') throw new WikiInputError('invalid', 'baseVersion is required');
  const page = activePage(db, input.pageId);
  const citations = citationsById(db, page.id);
  const blocks = (input.paragraphs as unknown[]).map((paragraph) =>
    paragraphSegments(paragraph, page.id, citations, db),
  );
  const found = db.prepare('SELECT * FROM sections WHERE id = ? AND page_id = ?').get(input.sectionId, page.id) as
    SectionRow | undefined;
  if (!found) throw new WikiInputError('section-not-found', `No section ${String(input.sectionId)} on this page`);
  if (found.version !== input.baseVersion) {
    throw new WikiInputError(
      'stale-version',
      `Section changed since version ${String(input.baseVersion)} (now ${found.version}); read the page again`,
    );
  }
  if ((found.heading === null) !== (heading === null)) {
    throw new WikiInputError('invalid', 'The lead has no heading and a section always has one');
  }
  const old = db.prepare('SELECT * FROM blocks WHERE section_id = ? ORDER BY position').all(found.id) as BlockRow[];
  const shown = displayNumbers([...citations.values()]);
  const text = (segmentsOf: Segment[][]) =>
    segmentsOf
      .map((segments) => {
        let line = '';
        let last: number | null = null;
        for (const segment of segments) {
          if ('t' in segment) {
            line += segment.t;
            last = null;
            continue;
          }
          const number = shown.get(segment.c) ?? null;
          if (number !== null && number === last) continue;
          line += `[${number ?? '?'}]`;
          last = number;
        }
        return line;
      })
      .join('\n\n');
  return {
    sectionId: found.id,
    heading,
    before: text(old.map((block) => parseSegments(block.content))),
    after: text(blocks),
  };
}

export function writeSection(
  db: Database.Database,
  input: WriteSectionInput,
  now: Date,
  options: {
    readonly userAccepted?: boolean;
  } = {},
): { sectionId: string; sectionVersion: number; pageVersion: number } {
  const heading =
    input.heading === null || input.heading === undefined ? null : requireText(input.heading, 'heading', 60);
  const summary = requireText(input.summary, 'summary', 200);
  if (!Array.isArray(input.paragraphs) || input.paragraphs.length === 0 || input.paragraphs.length > MAX_PARAGRAPHS) {
    throw new WikiInputError('invalid', `paragraphs is a list of 1 to ${MAX_PARAGRAPHS} paragraphs`);
  }
  if (typeof input.baseVersion !== 'number') throw new WikiInputError('invalid', 'baseVersion is required');
  const at = now.toISOString();
  return db.transaction(() => {
    const page = activePage(db, input.pageId);
    const citations = citationsById(db, page.id);
    const blocks = (input.paragraphs as unknown[]).map((paragraph) =>
      paragraphSegments(paragraph, page.id, citations, db),
    );
    let section: SectionRow;
    let before: string | null = null;
    let beforeSnapshot: SectionSnapshot | null = null;
    if (input.sectionId !== undefined && input.sectionId !== null) {
      const found = db.prepare('SELECT * FROM sections WHERE id = ? AND page_id = ?').get(input.sectionId, page.id) as
        SectionRow | undefined;
      if (!found) throw new WikiInputError('section-not-found', `No section ${String(input.sectionId)} on this page`);
      if (found.version !== input.baseVersion) {
        throw new WikiInputError(
          'stale-version',
          `Section changed since version ${String(input.baseVersion)} (now ${found.version}); read the page again`,
        );
      }
      const old = db.prepare('SELECT * FROM blocks WHERE section_id = ? ORDER BY position').all(found.id) as BlockRow[];
      if (
        !options.userAccepted &&
        (old.some((block) => block.hand_edited) ||
          db
            .prepare(
              `SELECT 1 FROM changes WHERE page_id = ? AND section_id = ? AND cause IN ('hand-edit', 'revert') LIMIT 1`,
            )
            .get(page.id, found.id))
      ) {
        throw new WikiInputError('hand-edited', 'The user edited this section by hand; it can only be suggested');
      }
      if ((found.heading === null) !== (heading === null)) {
        throw new WikiInputError('invalid', 'The lead has no heading and a section always has one');
      }
      beforeSnapshot = { heading: found.heading, blocks: old.map((block) => parseSegments(block.content)) };
      before = sectionText(found.heading, beforeSnapshot.blocks as Segment[][], citations);
      db.prepare('DELETE FROM blocks WHERE section_id = ?').run(found.id);
      db.prepare('UPDATE sections SET heading = ?, version = version + 1, updated_at = ? WHERE id = ?').run(
        heading,
        at,
        found.id,
      );
      section = { ...found, heading, version: found.version + 1 };
    } else {
      if (page.version !== input.baseVersion) {
        throw new WikiInputError(
          'stale-version',
          `Page changed since version ${String(input.baseVersion)} (now ${page.version}); read the page again`,
        );
      }
      const hasLead = db
        .prepare(
          `SELECT 1 FROM sections s WHERE s.page_id = ? AND s.heading IS NULL
           AND EXISTS (SELECT 1 FROM blocks b WHERE b.section_id = s.id)`,
        )
        .get(page.id);
      if (heading === null && hasLead) throw new WikiInputError('invalid', 'The page already has a lead; rewrite it');
      const last = db.prepare('SELECT MAX(position) AS position FROM sections WHERE page_id = ?').get(page.id) as {
        position: number | null;
      };
      const position = heading === null ? -1 : (last.position ?? 0) + 1;
      section = { id: newId('sec'), page_id: page.id, position, heading, version: 1 };
      db.prepare(
        'INSERT INTO sections (id, page_id, position, heading, version, updated_at) VALUES (?, ?, ?, ?, 1, ?)',
      ).run(section.id, page.id, position, heading, at);
    }
    const changeId = recordChange(db, {
      pageId: page.id,
      sectionId: section.id,
      summary,
      cause: 'discussion',
      basis: input.basis,
      before,
      after: sectionText(heading, blocks, citations),
      snapshots: { before: beforeSnapshot, after: { heading, blocks } },
      at,
    });
    const insertBlock = db.prepare(
      `INSERT INTO blocks (id, section_id, position, content, version, last_editor) VALUES (?, ?, ?, ?, 1, 'soul')`,
    );
    const insertVersion = db.prepare(
      'INSERT INTO block_versions (block_id, version, content, change_id) VALUES (?, 1, ?, ?)',
    );
    blocks.forEach((segments, position) => {
      const blockId = newId('blk');
      const content = JSON.stringify(segments);
      insertBlock.run(blockId, section.id, position, content);
      insertVersion.run(blockId, content, changeId);
    });
    touchPage(db, page.id, at);
    return { sectionId: section.id, sectionVersion: section.version, pageVersion: page.version + 1 };
  })();
}

function isoDate(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
    throw new WikiInputError('invalid', 'askedOn is a date written YYYY-MM-DD');
  }
  return value;
}

export function addQuestion(
  db: Database.Database,
  input: {
    pageId: unknown;
    askedOn: unknown;
    question: unknown;
    answered: unknown;
    answer?: unknown;
    citations?: unknown;
    basis: WriteBasis;
  },
  now: Date,
): { questionId: string } {
  const question = requireText(input.question, 'question', 300);
  const askedOn = isoDate(input.askedOn);
  if (typeof input.answered !== 'boolean') throw new WikiInputError('invalid', 'answered is true or false');
  const answer =
    input.answer === undefined || input.answer === null || input.answer === ''
      ? null
      : requireText(input.answer, 'answer', 300);
  const ids = input.citations === undefined ? [] : input.citations;
  if (!Array.isArray(ids)) throw new WikiInputError('invalid', 'citations is a list');
  return db.transaction(() => {
    const page = activePage(db, input.pageId);
    const citations = citationsById(db, page.id);
    for (const id of ids) {
      if (typeof id !== 'string' || !citations.has(id)) {
        throw new WikiInputError('foreign-citation', `Citation ${String(id)} is not registered for this page`);
      }
    }
    const questionId = newId('q');
    db.prepare(
      `INSERT INTO questions (id, page_id, asked_on, question, answered, answer, citation_ids, origin, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      questionId,
      page.id,
      askedOn,
      question,
      input.answered ? 1 : 0,
      answer,
      JSON.stringify(ids),
      input.basis.kind === 'backfill' ? 'backfill' : 'discussion',
      now.toISOString(),
    );
    touchPage(db, page.id, now.toISOString());
    return { questionId };
  })();
}

export function appendQuestionCitations(
  db: Database.Database,
  input: {
    questionId: unknown;
    citations: unknown;
    pageIds: ReadonlySet<string>;
    segment: { readonly sessionId: string; readonly epoch: number };
    turns: readonly ConversationTurn[];
  },
  now: Date,
): { questionId: string; added: string[]; citations: unknown[] } {
  if (typeof input.questionId !== 'string' || !input.questionId) {
    throw new WikiInputError('invalid', 'questionId is required');
  }
  const ids = input.citations;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 4) {
    throw new WikiInputError('invalid', 'citations is a list of one to four citation ids');
  }
  return db.transaction(() => {
    const question = db.prepare('SELECT * FROM questions WHERE id = ?').get(input.questionId) as
      { id: string; page_id: string; origin: string; citation_ids: string } | undefined;
    if (!question) throw new WikiInputError('question-not-found', `No question ${String(input.questionId)}`);
    const page = activePage(db, question.page_id);
    if (!input.pageIds.has(page.id)) {
      throw new WikiInputError('basis-rejected', 'This question is not on a page this discussion’s backfill wrote');
    }
    if (question.origin !== 'backfill') {
      throw new WikiInputError('basis-rejected', 'Only a question a backfill registered gets citations this way');
    }
    const citations = citationsById(db, page.id);
    for (const id of ids) {
      const citation = typeof id === 'string' ? citations.get(id) : undefined;
      if (!citation) {
        throw new WikiInputError('foreign-citation', `Citation ${String(id)} is not registered for this page`);
      }
      if (citation.kind !== 'conversation') {
        throw new WikiInputError('invalid', `Citation ${id} is not a conversation citation`);
      }
      const locator = JSON.parse(citation.locator) as { sessionId?: unknown; epoch?: unknown; refs?: unknown };
      if (
        locator.sessionId !== input.segment.sessionId ||
        locator.epoch !== input.segment.epoch ||
        !Array.isArray(locator.refs) ||
        locator.refs.length === 0 ||
        !locator.refs.every((ref) =>
          input.turns.some(
            (turn) => turn.epoch === input.segment.epoch && turn.dir === ref?.dir && turn.seq === ref?.seq,
          ),
        )
      ) {
        throw new WikiInputError('invalid', `Citation ${id} cites turns outside this discussion`);
      }
    }
    const before = JSON.parse(question.citation_ids) as unknown;
    const kept: unknown[] = Array.isArray(before) ? before : [];
    const added = [...new Set(ids as string[])].filter((id) => !kept.includes(id));
    const after = [...kept, ...added];
    if (added.length > 0) {
      db.prepare('UPDATE questions SET citation_ids = ? WHERE id = ?').run(JSON.stringify(after), question.id);
      touchPage(db, page.id, now.toISOString());
    }
    return { questionId: question.id, added, citations: after };
  })();
}

export function setRelated(
  db: Database.Database,
  input: { pageId: unknown; related: unknown; basis: WriteBasis },
  now: Date,
): { count: number } {
  if (!Array.isArray(input.related) || input.related.length > 8) {
    throw new WikiInputError('invalid', 'related is a list of up to 8 pages');
  }
  return db.transaction(() => {
    const page = activePage(db, input.pageId);
    const entries = (input.related as { pageId?: unknown; reason?: unknown }[]).map((entry) => {
      const other = activePage(db, entry?.pageId);
      if (other.id === page.id) throw new WikiInputError('invalid', 'A page is not related to itself');
      return { id: other.id, reason: requireText(entry.reason, 'reason', 120) };
    });
    db.prepare('DELETE FROM related WHERE page_id = ?').run(page.id);
    const insert = db.prepare('INSERT INTO related (page_id, related_page_id, reason) VALUES (?, ?, ?)');
    for (const entry of entries) insert.run(page.id, entry.id, entry.reason);
    touchPage(db, page.id, now.toISOString());
    return { count: entries.length };
  })();
}

function firstSentence(text: string): string {
  const match = /^.*?[。！？.!?](?=\s|$)/.exec(text);
  return (match ? match[0] : text).slice(0, 160);
}

export function listPages(db: Database.Database, query = ''): WikiPageListItem[] {
  const q = query.trim();
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const rows = db
    .prepare(
      `SELECT p.* FROM pages p
       WHERE p.status = 'active'
         AND EXISTS (SELECT 1 FROM sections s JOIN blocks b ON b.section_id = s.id WHERE s.page_id = p.id)
         ${
           q
             ? `AND (p.title LIKE @like ESCAPE '\\' OR p.subtitle LIKE @like ESCAPE '\\' OR EXISTS (
                  SELECT 1 FROM sections s JOIN blocks b ON b.section_id = s.id
                  WHERE s.page_id = p.id AND b.content LIKE @like ESCAPE '\\'))`
             : ''
         }
       ORDER BY p.updated_at DESC LIMIT 200`,
    )
    .all({ like }) as PageRow[];
  return rows.map((row) => {
    const lead = db
      .prepare(
        `SELECT b.content FROM sections s JOIN blocks b ON b.section_id = s.id
         WHERE s.page_id = ? ORDER BY s.position, b.position LIMIT 1`,
      )
      .get(row.id) as { content: string } | undefined;
    const text = lead
      ? parseSegments(lead.content)
          .map((segment) => ('t' in segment ? segment.t : ''))
          .join('')
      : '';
    return {
      id: row.id,
      title: row.title,
      subtitle: row.subtitle,
      summary: firstSentence(text),
      updatedAt: row.updated_at,
      backfilled: row.backfilled === 1,
    };
  });
}

export function displayNumbers(rows: readonly CitationRow[]): Map<string, number> {
  const sourceKey = (row: CitationRow) => {
    if (row.kind !== 'library' && row.kind !== 'web') return row.id;
    const locator = JSON.parse(row.locator) as { path?: unknown; url?: unknown };
    return `${row.kind}:${String(row.kind === 'library' ? locator.path : locator.url)}`;
  };
  const sorted = [...rows].sort((a, b) => a.number - b.number);
  const sourceNumbers = new Map<string, number>();
  const numbers = new Map<string, number>();
  for (const row of sorted) {
    const key = sourceKey(row);
    if (!sourceNumbers.has(key)) sourceNumbers.set(key, sourceNumbers.size + 1);
    numbers.set(row.id, sourceNumbers.get(key)!);
  }
  return numbers;
}

export function pageDisplayNumbers(db: Database.Database, pageId: string): Map<string, number> {
  return displayNumbers(db.prepare('SELECT * FROM citations WHERE page_id = ?').all(pageId) as CitationRow[]);
}

export function citationSummary(row: CitationRow, number = row.number): WikiCitationSummary {
  let at: string | null = null;
  if (row.kind === 'conversation' || row.kind === 'external') {
    const locator = JSON.parse(row.locator) as { at?: unknown };
    at = typeof locator.at === 'string' ? locator.at : null;
  }
  return { id: row.id, number, kind: row.kind, title: row.title, status: row.status, at };
}

export function readPage(db: Database.Database, pageId: string): WikiPageView | null {
  const page = db.prepare(`SELECT * FROM pages WHERE id = ? AND status = 'active'`).get(pageId) as PageRow | undefined;
  if (!page) return null;
  const citations = citationsById(db, page.id);
  const numbers = displayNumbers([...citations.values()]);
  const summary = (row: CitationRow) => citationSummary(row, numbers.get(row.id));
  const used = new Set<string>();
  const sections = (
    db
      .prepare(
        `SELECT * FROM sections s WHERE s.page_id = ?
         AND EXISTS (SELECT 1 FROM blocks b WHERE b.section_id = s.id) ORDER BY s.position`,
      )
      .all(page.id) as SectionRow[]
  ).map((section) => ({
    id: section.id,
    heading: section.heading,
    version: section.version,
    paragraphs: (
      db.prepare('SELECT * FROM blocks WHERE section_id = ? ORDER BY position').all(section.id) as BlockRow[]
    ).map((block) => ({
      id: block.id,
      version: block.version,
      handEdited: block.hand_edited === 1,
      segments: parseSegments(block.content).map((segment): WikiSegmentView => {
        if ('t' in segment) return { text: segment.t };
        used.add(segment.c);
        const citation = citations.get(segment.c);
        return { citation: citation ? summary(citation) : null };
      }),
    })),
  }));
  const questions = (
    db.prepare('SELECT * FROM questions WHERE page_id = ? ORDER BY asked_on, created_at').all(page.id) as {
      id: string;
      asked_on: string;
      question: string;
      answered: number;
      answer: string | null;
      citation_ids: string;
    }[]
  ).map((row) => {
    const ids = JSON.parse(row.citation_ids) as string[];
    ids.forEach((id) => used.add(id));
    return {
      id: row.id,
      askedOn: row.asked_on,
      question: row.question,
      answered: row.answered === 1,
      answer: row.answer,
      citations: ids
        .map((id) => citations.get(id))
        .filter((c): c is CitationRow => !!c)
        .map(summary),
    };
  });
  const related = (
    db
      .prepare(
        `SELECT r.related_page_id AS id, p.title, r.reason FROM related r JOIN pages p ON p.id = r.related_page_id
         WHERE r.page_id = ? AND p.status = 'active' ORDER BY p.title`,
      )
      .all(page.id) as { id: string; title: string; reason: string }[]
  ).map((row) => ({ pageId: row.id, title: row.title, reason: row.reason }));
  const changeCount = (db.prepare('SELECT COUNT(*) AS n FROM changes WHERE page_id = ?').get(page.id) as { n: number })
    .n;
  return {
    id: page.id,
    title: page.title,
    subtitle: page.subtitle,
    version: page.version,
    backfilled: page.backfilled === 1,
    createdAt: page.created_at,
    updatedAt: page.updated_at,
    changeCount: Math.max(0, changeCount - 1),
    sections,
    questions,
    citations: [...citations.values()]
      .filter((row) => used.has(row.id))
      .sort((a, b) => a.number - b.number)
      .filter((row, index, rows) => rows.findIndex((other) => numbers.get(other.id) === numbers.get(row.id)) === index)
      .map(summary)
      .sort((a, b) => a.number - b.number),
    allCitations: [...citations.values()].sort((a, b) => a.number - b.number).map(summary),
    related,
  };
}

export function citedSentences(
  db: Database.Database,
  pageId: string,
): { blockId: string; sectionId: string; text: string; citations: CitationRow[] }[] {
  const citations = citationsById(db, pageId);
  const blocks = db
    .prepare(
      `SELECT b.id, b.section_id, b.content FROM blocks b JOIN sections s ON s.id = b.section_id
       WHERE s.page_id = ? ORDER BY s.position, b.position`,
    )
    .all(pageId) as { id: string; section_id: string; content: string }[];
  const sentences: { blockId: string; sectionId: string; text: string; citations: CitationRow[] }[] = [];
  for (const block of blocks) {
    let current: { blockId: string; sectionId: string; text: string; citations: CitationRow[] } | null = null;
    for (const segment of parseSegments(block.content)) {
      if ('t' in segment) {
        if (!segment.t.trim()) continue;
        current = { blockId: block.id, sectionId: block.section_id, text: segment.t.trim(), citations: [] };
        sentences.push(current);
      } else if (current) {
        const row = citations.get(segment.c);
        if (row) current.citations.push(row);
      }
    }
  }
  return sentences;
}

export function replaceUnsourcedCitation(
  db: Database.Database,
  input: {
    citationId: string;
    kind: 'library' | 'conversation';
    title: string;
    locator: Record<string, unknown>;
    quoted: string;
    createdBy: string;
    basis: WriteBasis;
    summary: string;
  },
  now: Date,
): { citationId: string; number: number } {
  const at = now.toISOString();
  return db.transaction(() => {
    const row = citationRow(db, input.citationId);
    if (!row) throw new WikiInputError('citation-not-found', `No citation ${input.citationId}`);
    activePage(db, row.page_id);
    if (row.kind !== 'unsourced') {
      throw new WikiInputError('stale-version', 'This citation already has a source; read the page again');
    }
    db.prepare(
      `UPDATE citations SET kind = ?, title = ?, locator = ?, quoted = ?, status = 'valid', created_by = ? WHERE id = ?`,
    ).run(
      input.kind,
      input.title,
      JSON.stringify({ ...input.locator, basis: input.basis.messageId }),
      input.quoted,
      input.createdBy,
      row.id,
    );
    recordChange(db, {
      pageId: row.page_id,
      sectionId: null,
      summary: input.summary,
      cause: 'discussion',
      basis: input.basis,
      before: row.title,
      after: input.title,
      at,
    });
    touchPage(db, row.page_id, at);
    return { citationId: row.id, number: row.number };
  })();
}

export function citationRow(db: Database.Database, citationId: string): CitationRow | null {
  return (db.prepare('SELECT * FROM citations WHERE id = ?').get(citationId) as CitationRow | undefined) ?? null;
}

export function libraryCitationUses(
  db: Database.Database,
  docPath: string,
): {
  citationId: string;
  pageId: string;
  pageTitle: string;
  section: string | null;
  sentence: string;
  locator: Record<string, unknown>;
}[] {
  const rows = db
    .prepare(
      `SELECT c.*, p.title AS page_title FROM citations c JOIN pages p ON p.id = c.page_id
       WHERE c.kind = 'library' AND p.status = 'active'`,
    )
    .all() as (CitationRow & { page_title: string })[];
  const uses: ReturnType<typeof libraryCitationUses> = [];
  for (const row of rows) {
    const locator = JSON.parse(row.locator) as Record<string, unknown>;
    if (locator.path !== docPath) continue;
    const blocks = db
      .prepare(
        `SELECT b.content, s.heading FROM blocks b JOIN sections s ON s.id = b.section_id
         WHERE s.page_id = ? ORDER BY s.position, b.position`,
      )
      .all(row.page_id) as { content: string; heading: string | null }[];
    for (const block of blocks) {
      const segments = parseSegments(block.content);
      segments.forEach((segment, index) => {
        if (!('c' in segment) || segment.c !== row.id) return;
        let sentence = '';
        for (let back = index - 1; back >= 0; back -= 1) {
          const previous = segments[back]!;
          if ('t' in previous && previous.t.trim()) {
            sentence = previous.t.trim();
            break;
          }
        }
        uses.push({
          citationId: row.id,
          pageId: row.page_id,
          pageTitle: row.page_title,
          section: block.heading,
          sentence,
          locator,
        });
      });
    }
  }
  return uses;
}
