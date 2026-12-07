import type Database from 'better-sqlite3';
import { z } from 'zod';

import type { WikiChangeCause, WikiChangeView } from '../../shared/contracts/shared/wiki-wire.js';
import { safeJsonDecode } from '../../shared/util/safe-json.js';
import { topicName } from './conversations.js';
import {
  activePage,
  citationsById,
  newId,
  pageDisplayNumbers,
  parseSegments,
  sectionText,
  touchPage,
  WikiInputError,
  type BlockRow,
  type CitationRow,
  type Segment,
  type SectionRow,
  type SectionSnapshot,
} from './store.js';

const MAX_PARAGRAPH_TEXT = 4000;
const MAX_SEGMENTS = 400;
const REQUEST_ID = /^[A-Za-z0-9_-]{8,100}$/;

export function checkParagraph(citations: ReadonlyMap<string, CitationRow>, raw: unknown): Segment[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SEGMENTS) {
    throw new WikiInputError('invalid', `A paragraph is a list of 1 to ${MAX_SEGMENTS} segments`);
  }
  const segments: Segment[] = [];
  const sentenceCitations = new Set<string>();
  let length = 0;
  for (const item of raw as unknown[]) {
    const entry = item as { t?: unknown; c?: unknown } | null;
    const keys = entry && typeof entry === 'object' ? Object.keys(entry) : [];
    if (keys.length === 1 && typeof entry!.t === 'string') {
      // eslint-disable-next-line no-control-regex
      const text = entry!.t.replace(/[\r\n\t\u2028\u2029]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '');
      if (!text) continue;
      sentenceCitations.clear();
      length += text.length;
      const last = segments[segments.length - 1];
      if (last && 't' in last) segments[segments.length - 1] = { t: last.t + text };
      else segments.push({ t: text });
      continue;
    }
    if (keys.length === 1 && typeof entry!.c === 'string') {
      if (!citations.has(entry!.c)) {
        throw new WikiInputError('foreign-citation', `Citation ${entry!.c} is not registered for this page`);
      }
      if (!sentenceCitations.has(entry!.c)) {
        segments.push({ c: entry!.c });
        sentenceCitations.add(entry!.c);
      }
      continue;
    }
    throw new WikiInputError('invalid', 'A segment is { t: text } or { c: citation id }');
  }
  if (length > MAX_PARAGRAPH_TEXT) {
    throw new WikiInputError('invalid', `A paragraph is at most ${MAX_PARAGRAPH_TEXT} characters`);
  }
  if (!segments.some((segment) => 't' in segment && segment.t.trim())) {
    throw new WikiInputError('invalid', 'A paragraph needs some text');
  }
  return segments;
}

export function requireRequestId(value: unknown): string {
  if (typeof value !== 'string' || !REQUEST_ID.test(value)) {
    throw new WikiInputError('invalid', 'requestId is an operation id of 8 to 100 letters, digits, - or _');
  }
  return value;
}

export function replayPanelResult<T>(raw: string, schema: z.ZodType<T>): T {
  const decoded = safeJsonDecode(raw, schema);
  if (decoded.value === null) {
    throw new WikiInputError('request-reused', 'This operation id was used by an earlier version; send a new one');
  }
  return decoded.value;
}

export function panelWrite<T>(
  db: Database.Database,
  input: { requestId: unknown; action: string; actor: string; target: string },
  now: Date,
  write: () => T,
  stored: z.ZodType<T>,
): T {
  const requestId = requireRequestId(input.requestId);
  return db.transaction(() => {
    const prior = db.prepare('SELECT action, target, result FROM panel_writes WHERE request_id = ?').get(requestId) as
      { action: string; target: string; result: string } | undefined;
    if (prior) {
      if (prior.action !== input.action || prior.target !== input.target) {
        throw new WikiInputError('request-reused', 'This operation id was used for another write');
      }
      return replayPanelResult(prior.result, stored);
    }
    const result = write();
    db.prepare(
      'INSERT INTO panel_writes (request_id, action, actor, target, result, at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(requestId, input.action, input.actor, input.target, JSON.stringify(result), now.toISOString());
    return result;
  })();
}

function sectionBlocks(db: Database.Database, sectionId: string): BlockRow[] {
  return db.prepare('SELECT * FROM blocks WHERE section_id = ? ORDER BY position').all(sectionId) as BlockRow[];
}

function snapshotOf(section: SectionRow, blocks: readonly BlockRow[]): SectionSnapshot | null {
  if (blocks.length === 0) return null;
  return { heading: section.heading, blocks: blocks.map((block) => parseSegments(block.content)) };
}

function textOf(snapshot: SectionSnapshot | null, citations: Map<string, CitationRow>): string | null {
  return snapshot ? sectionText(snapshot.heading, snapshot.blocks as Segment[][], citations) : null;
}

interface UserChange {
  readonly kind: 'hand-edit' | 'revert';
  readonly actor: string;
  readonly requestId: string;
  readonly revertOf?: string;
  readonly revertOfAt?: string;
}

function recordUserChange(
  db: Database.Database,
  input: {
    pageId: string;
    sectionId: string;
    cause: UserChange;
    before: SectionSnapshot | null;
    after: SectionSnapshot | null;
    citations: Map<string, CitationRow>;
    at: string;
  },
): string {
  const id = newId('chg');
  db.prepare(
    `INSERT INTO changes (id, page_id, section_id, at, summary, cause, cause_ref, before_text, after_text, before_blocks, after_blocks)
     VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.pageId,
    input.sectionId,
    input.at,
    input.cause.kind,
    JSON.stringify(input.cause),
    textOf(input.before, input.citations),
    textOf(input.after, input.citations),
    JSON.stringify(input.before),
    JSON.stringify(input.after),
  );
  return id;
}

const saveBlockResult = z.object({
  blockId: z.string(),
  version: z.number(),
  sectionVersion: z.number(),
  pageVersion: z.number(),
  changeId: z.string().nullable(),
});

const revertResult = z.object({
  changeId: z.string(),
  sectionId: z.string(),
  sectionVersion: z.number(),
  pageVersion: z.number(),
});

export interface SaveBlockResult {
  readonly blockId: string;
  readonly version: number;
  readonly sectionVersion: number;
  readonly pageVersion: number;
  readonly changeId: string | null;
}

export function saveBlock(
  db: Database.Database,
  input: { blockId: string; version: unknown; segments: unknown; requestId: unknown; actor: string },
  now: Date,
): SaveBlockResult {
  if (typeof input.version !== 'number') throw new WikiInputError('invalid', 'version is required');
  const at = now.toISOString();
  return panelWrite(
    db,
    { requestId: input.requestId, action: 'save-block', actor: input.actor, target: input.blockId },
    now,
    () => {
      const block = db.prepare('SELECT * FROM blocks WHERE id = ?').get(input.blockId) as BlockRow | undefined;
      const section = block
        ? (db.prepare('SELECT * FROM sections WHERE id = ?').get(block.section_id) as SectionRow | undefined)
        : undefined;
      if (!block || !section) throw new WikiInputError('section-not-found', `No paragraph ${input.blockId}`);
      const page = activePage(db, section.page_id);
      if (block.version !== input.version) {
        throw new WikiInputError(
          'stale-version',
          `The paragraph changed since version ${String(input.version)} (now ${block.version}); reload the page`,
        );
      }
      const citations = citationsById(db, page.id);
      const segments = checkParagraph(citations, input.segments);
      const content = JSON.stringify(segments);
      if (content === block.content) {
        return {
          blockId: block.id,
          version: block.version,
          sectionVersion: section.version,
          pageVersion: page.version,
          changeId: null,
        };
      }
      const blocksBefore = sectionBlocks(db, section.id);
      const before = snapshotOf(section, blocksBefore);
      const after: SectionSnapshot = {
        heading: section.heading,
        blocks: blocksBefore.map((row) => (row.id === block.id ? segments : parseSegments(row.content))),
      };
      const changeId = recordUserChange(db, {
        pageId: page.id,
        sectionId: section.id,
        cause: { kind: 'hand-edit', actor: input.actor, requestId: input.requestId as string },
        before,
        after,
        citations,
        at,
      });
      const version = block.version + 1;
      db.prepare(`UPDATE blocks SET content = ?, hand_edited = 1, version = ?, last_editor = 'user' WHERE id = ?`).run(
        content,
        version,
        block.id,
      );
      db.prepare('INSERT INTO block_versions (block_id, version, content, change_id) VALUES (?, ?, ?, ?)').run(
        block.id,
        version,
        content,
        changeId,
      );
      db.prepare('UPDATE sections SET version = version + 1, updated_at = ? WHERE id = ?').run(at, section.id);
      touchPage(db, page.id, at);
      return {
        blockId: block.id,
        version,
        sectionVersion: section.version + 1,
        pageVersion: page.version + 1,
        changeId,
      };
    },
    saveBlockResult,
  );
}

interface ChangeRow {
  id: string;
  page_id: string;
  section_id: string | null;
  at: string;
  summary: string;
  cause: WikiChangeCause;
  cause_ref: string;
  before_text: string | null;
  after_text: string | null;
  before_blocks: string | null;
  after_blocks: string | null;
  rowid: number;
}

function sectionChanges(db: Database.Database, sectionId: string): ChangeRow[] {
  return db
    .prepare('SELECT rowid, * FROM changes WHERE section_id = ? ORDER BY at, rowid')
    .all(sectionId) as ChangeRow[];
}

function afterSnapshot(db: Database.Database, change: ChangeRow): SectionSnapshot | null | undefined {
  if (change.after_blocks !== null) return JSON.parse(change.after_blocks) as SectionSnapshot | null;
  const versions = db
    .prepare('SELECT content FROM block_versions WHERE change_id = ? ORDER BY rowid')
    .all(change.id) as { content: string }[];
  if (versions.length === 0) return undefined;
  const section = db.prepare('SELECT heading FROM sections WHERE id = ?').get(change.section_id) as
    { heading: string | null } | undefined;
  return { heading: section?.heading ?? null, blocks: versions.map((row) => parseSegments(row.content)) };
}

function beforeSnapshot(db: Database.Database, change: ChangeRow): SectionSnapshot | null | undefined {
  if (change.before_blocks !== null) return JSON.parse(change.before_blocks) as SectionSnapshot | null;
  if (!change.section_id) return undefined;
  const history = sectionChanges(db, change.section_id);
  const index = history.findIndex((row) => row.id === change.id);
  if (index < 0) return undefined;
  if (index === 0) return change.before_text === null ? null : undefined;
  return afterSnapshot(db, history[index - 1]!);
}

export function revertChange(
  db: Database.Database,
  input: { changeId: string; sectionVersion: unknown; requestId: unknown; actor: string },
  now: Date,
): { changeId: string; sectionId: string; sectionVersion: number; pageVersion: number } {
  if (typeof input.sectionVersion !== 'number') throw new WikiInputError('invalid', 'sectionVersion is required');
  const at = now.toISOString();
  return panelWrite(
    db,
    { requestId: input.requestId, action: 'revert', actor: input.actor, target: input.changeId },
    now,
    () => {
      const change = db.prepare('SELECT rowid, * FROM changes WHERE id = ?').get(input.changeId) as
        ChangeRow | undefined;
      if (!change) throw new WikiInputError('invalid', `No change ${input.changeId}`);
      const page = activePage(db, change.page_id);
      const section = change.section_id
        ? (db.prepare('SELECT * FROM sections WHERE id = ? AND page_id = ?').get(change.section_id, page.id) as
            SectionRow | undefined)
        : undefined;
      if (!section) throw new WikiInputError('invalid', 'This change is not about a section and cannot be reverted');
      if (section.version !== input.sectionVersion) {
        throw new WikiInputError(
          'stale-version',
          `The section changed since version ${String(input.sectionVersion)} (now ${section.version}); reload the page`,
        );
      }
      const target = beforeSnapshot(db, change);
      if (target === undefined) throw new WikiInputError('invalid', 'This change did not keep what came before it');
      const citations = citationsById(db, page.id);
      const blocks = target ? target.blocks.map((segments) => checkParagraph(citations, segments)) : [];
      const current = sectionBlocks(db, section.id);
      const heading = target ? target.heading : section.heading;
      const changeId = recordUserChange(db, {
        pageId: page.id,
        sectionId: section.id,
        cause: {
          kind: 'revert',
          actor: input.actor,
          requestId: input.requestId as string,
          revertOf: change.id,
          revertOfAt: change.at,
        },
        before: snapshotOf(section, current),
        after: target ? { heading, blocks } : null,
        citations,
        at,
      });
      db.prepare('DELETE FROM blocks WHERE section_id = ?').run(section.id);
      const insertBlock = db.prepare(
        `INSERT INTO blocks (id, section_id, position, content, hand_edited, version, last_editor) VALUES (?, ?, ?, ?, 1, 1, 'user')`,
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
      db.prepare('UPDATE sections SET heading = ?, version = version + 1, updated_at = ? WHERE id = ?').run(
        heading,
        at,
        section.id,
      );
      touchPage(db, page.id, at);
      return { changeId, sectionId: section.id, sectionVersion: section.version + 1, pageVersion: page.version + 1 };
    },
    revertResult,
  );
}

const causeRef = z.record(z.string(), z.unknown());

function causeOf(row: ChangeRow): WikiChangeView['because'] {
  const ref = safeJsonDecode(row.cause_ref, causeRef).value ?? {};
  const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
  const topic =
    ref.kind === 'external'
      ? 'Lody'
      : typeof ref.agentGroupId === 'string' && ref.agentGroupId
        ? topicName(ref.agentGroupId)
        : null;
  switch (row.cause) {
    case 'suggestion':
      return { kind: 'suggestion', comment: text(ref.text) };
    case 'hand-edit':
      return { kind: 'hand-edit' };
    case 'revert':
      return { kind: 'revert', revertOfAt: text(ref.revertOfAt) };
    case 'create':
      return { kind: ref.kind === 'requested' ? 'requested' : 'agreed', topic };
    case 'backfill':
      return { kind: 'backfill', topic };
    default:
      return { kind: 'discussion', topic };
  }
}

export function listChanges(db: Database.Database, pageId: string): WikiChangeView[] | null {
  const page = db.prepare(`SELECT id FROM pages WHERE id = ? AND status = 'active'`).get(pageId);
  if (!page) return null;
  const sections = new Map(
    (db.prepare('SELECT * FROM sections WHERE page_id = ?').all(pageId) as SectionRow[]).map((row) => [row.id, row]),
  );
  const rows = db
    .prepare('SELECT rowid, * FROM changes WHERE page_id = ? ORDER BY at DESC, rowid DESC LIMIT 200')
    .all(pageId) as ChangeRow[];
  const shown = pageDisplayNumbers(db, pageId);
  return rows.map((row) => {
    const section = row.section_id ? sections.get(row.section_id) : undefined;
    const snapshot = row.after_blocks ? (JSON.parse(row.after_blocks) as SectionSnapshot | null) : null;
    const heading = section ? section.heading : (snapshot?.heading ?? null);
    const text = (kept: SectionSnapshot | null | undefined, stored: string | null) => {
      if (kept !== undefined) return kept ? shownText(kept, shown) : null;
      return stored === null ? null : stripHeading(stored, heading);
    };
    const traced = row.section_id !== null;
    const before = text(traced ? beforeSnapshot(db, row) : undefined, row.before_text);
    const after = text(traced ? afterSnapshot(db, row) : undefined, row.after_text);
    return {
      id: row.id,
      at: row.at,
      sectionId: row.section_id,
      section: row.section_id ? heading : null,
      lead: row.section_id !== null && section !== undefined && section.heading === null,
      summary: row.summary,
      because: causeOf(row),
      before,
      after,
      sectionVersion: section ? section.version : null,
      revertible: section !== undefined && beforeSnapshot(db, row) !== undefined,
    };
  });
}

function shownText(snapshot: SectionSnapshot, shown: Map<string, number>): string {
  return snapshot.blocks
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
}

function stripHeading(text: string, heading: string | null): string {
  if (heading && text.startsWith(`${heading}\n\n`)) return text.slice(heading.length + 2);
  if (heading && text === heading) return '';
  return text;
}
