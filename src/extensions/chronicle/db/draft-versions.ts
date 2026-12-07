import { createHash } from 'node:crypto';

import type { Database } from 'better-sqlite3';

import { getReadonlyDb } from './connection.js';
import { computeDraftHunks, defaultDraftChangeKind, type DraftChangeKind, type DraftHunk } from './draft-diff.js';
import { ChronicleInvalidInputError } from './helpers.js';

export const DRAFT_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS draft_versions (
  fragment_id INTEGER PRIMARY KEY REFERENCES fragments(id),
  document_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  previous_fragment_id INTEGER REFERENCES fragments(id),
  content_sha256 TEXT NOT NULL,
  title TEXT,
  source_updated_at TEXT,
  changes TEXT NOT NULL,
  committed_at TEXT NOT NULL,
  committed_by TEXT NOT NULL,
  UNIQUE (document_key, version)
);
CREATE INDEX IF NOT EXISTS idx_draft_versions_previous ON draft_versions(previous_fragment_id);
CREATE TABLE IF NOT EXISTS draft_skips (
  document_key TEXT PRIMARY KEY,
  content_sha256 TEXT NOT NULL,
  skipped_at TEXT NOT NULL,
  skipped_by TEXT NOT NULL
);`;

export function applyDraftSchema(db: Database): void {
  db.exec(DRAFT_TABLES_SQL);
}

export function latestDraftVersionSql(column: string): string {
  return `${column} NOT IN (SELECT previous_fragment_id FROM draft_versions WHERE previous_fragment_id IS NOT NULL)`;
}

export function draftContentSha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

const DOCUMENT_KEY_RE = /^(purewriter|paste|voice):[A-Za-z0-9_-]{1,80}$/;

export function assertDraftDocumentKey(key: string): void {
  if (!DOCUMENT_KEY_RE.test(key)) throw new ChronicleInvalidInputError('document_key is not a draft key');
}

export interface DraftChange extends Omit<DraftHunk, 'contextBefore' | 'contextAfter'> {
  kind: DraftChangeKind;
}

export interface DraftVersionRow {
  fragment_id: number;
  document_key: string;
  version: number;
  previous_fragment_id: number | null;
  content_sha256: string;
  title: string | null;
  source_updated_at: string | null;
  changes: string;
  committed_at: string;
  committed_by: string;
}

export function latestDraftVersion(db: Database, documentKey: string): DraftVersionRow | undefined {
  return db
    .prepare('SELECT * FROM draft_versions WHERE document_key = ? ORDER BY version DESC LIMIT 1')
    .get(documentKey) as DraftVersionRow | undefined;
}

export function draftVersionForFragment(db: Database, fragmentId: number): DraftVersionRow | undefined {
  return db.prepare('SELECT * FROM draft_versions WHERE fragment_id = ?').get(fragmentId) as
    DraftVersionRow | undefined;
}

export function listDraftVersions(db: Database, documentKey: string): DraftVersionRow[] {
  return db
    .prepare('SELECT * FROM draft_versions WHERE document_key = ? ORDER BY version DESC')
    .all(documentKey) as DraftVersionRow[];
}

function parseChanges(row: DraftVersionRow): DraftChange[] {
  return JSON.parse(row.changes) as DraftChange[];
}

export interface DraftCitingStatement {
  id: number;
  content: string;
}

interface StatementSpan extends DraftCitingStatement {
  start: number;
  end: number;
}

type ChangeOffsets = Pick<DraftChange, 'oldStart' | 'oldEnd' | 'newStart' | 'newEnd'>;

function carrySpan(start: number, end: number, changes: readonly ChangeOffsets[]): [number, number] {
  const carry = (position: number, isEnd: boolean): number => {
    let shift = 0;
    for (const change of changes) {
      if (isEnd ? position <= change.oldStart : position < change.oldStart) break;
      if (isEnd ? position <= change.oldEnd : position < change.oldEnd) return isEnd ? change.newEnd : change.newStart;
      shift = change.newEnd - change.oldEnd;
    }
    return position + shift;
  };
  return [carry(start, false), carry(end, true)];
}

function liveStatementSpans(db: Database, documentKey: string, version: number): StatementSpan[] {
  const versions = (
    db
      .prepare(
        `SELECT v.*, f.raw_text FROM draft_versions v JOIN fragments f ON f.id = v.fragment_id
          WHERE v.document_key = ? AND v.version <= ? ORDER BY v.version`,
      )
      .all(documentKey, version) as Array<DraftVersionRow & { raw_text: string }>
  ).map((row) => ({ row, changes: parseChanges(row) }));
  const statements = db
    .prepare(
      `SELECT s.id, s.content, s.excerpt, s.span_start, v.version FROM statements s
        JOIN draft_versions v ON v.fragment_id = s.fragment_id
       WHERE v.document_key = ? AND v.version <= ? AND s.retracted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM statement_links l JOIN statements c ON c.id = l.from_id
                          WHERE l.to_id = s.id AND l.kind = 'corrects' AND c.retracted_at IS NULL)`,
    )
    .all(documentKey, version) as Array<{
    id: number;
    content: string;
    excerpt: string;
    span_start: number | null;
    version: number;
  }>;
  return statements.flatMap((statement) => {
    if (statement.span_start === null) return [];
    let span: [number, number] = [statement.span_start, statement.span_start + statement.excerpt.length];
    let text = '';
    for (const { row, changes } of versions) {
      if (row.version === statement.version) text = row.raw_text;
      if (row.version <= statement.version) continue;
      const words = text.slice(span[0], span[1]);
      span = carrySpan(span[0], span[1], changes);
      span = followWords(words, text, row.raw_text, span);
      text = row.raw_text;
    }
    return [{ id: statement.id, content: statement.content, start: span[0], end: span[1] }];
  });
}

function countOf(words: string, text: string): number {
  let count = 0;
  for (let at = text.indexOf(words); at >= 0; at = text.indexOf(words, at + words.length)) count += 1;
  return count;
}

function followWords(words: string, before: string, after: string, span: [number, number]): [number, number] {
  if (!words || after.slice(span[0], span[1]) === words) return span;
  if (span[0] < span[1] && countOf(words, after) < countOf(words, before)) return span;
  const inside = after.slice(span[0], span[1]).indexOf(words);
  if (inside >= 0) return [span[0] + inside, span[0] + inside + words.length];
  let nearest = -1;
  for (let at = after.indexOf(words); at >= 0; at = after.indexOf(words, at + 1)) {
    if (nearest < 0 || Math.abs(at - span[0]) < Math.abs(nearest - span[0])) nearest = at;
  }
  return nearest >= 0 ? [nearest, nearest + words.length] : span;
}

const SENTENCE_CLOSERS = '”’"\'）)』」》】';

function isSentenceEnd(text: string, index: number): boolean {
  const char = text[index];
  if (char === undefined) return false;
  if ('。！？!?；;…\n'.includes(char)) return true;
  return char === '.' && (index + 1 >= text.length || /\s/.test(text[index + 1]!));
}

function endsSentence(words: string): boolean {
  const trimmed = words.trimEnd();
  let last = trimmed.length - 1;
  while (last >= 0 && SENTENCE_CLOSERS.includes(trimmed[last]!)) last -= 1;
  return last >= 0 && (isSentenceEnd(trimmed, last) || trimmed[last] === '.');
}

function pointTouches(span: { start: number; end: number }, point: number, words: string, text: string): boolean {
  if (span.start < point && point < span.end) return true;
  if (endsSentence(words) || words.startsWith('\n') || words.endsWith('\n')) return false;
  if (point === span.start) return true;
  return point === span.end && !endsSentence(text.slice(0, point));
}

function touches(
  span: Pick<StatementSpan, 'start' | 'end'>,
  change: Pick<DraftChange, 'oldStart' | 'oldEnd' | 'newText'>,
  previousText: string,
): boolean {
  if (change.oldStart === change.oldEnd) return pointTouches(span, change.oldStart, change.newText, previousText);
  return change.oldStart < span.end && change.oldEnd > span.start;
}

function citing(
  spans: readonly StatementSpan[],
  change: Pick<DraftChange, 'oldStart' | 'oldEnd' | 'newText'>,
  previousText: string,
): DraftCitingStatement[] {
  return spans.filter((span) => touches(span, change, previousText)).map(({ id, content }) => ({ id, content }));
}

export interface DraftPreviewChange extends DraftHunk {
  defaultKind: DraftChangeKind | null;
  statements: DraftCitingStatement[];
}

export interface DraftPreview {
  documentKey: string;
  baseVersion: number;
  nextVersion: number;
  contentSha256: string;
  unchanged: boolean;
  changes: DraftPreviewChange[];
  fingerprint: string;
}

export function previewDraftVersion(db: Database, documentKey: string, text: string): DraftPreview {
  assertDraftDocumentKey(documentKey);
  const latest = latestDraftVersion(db, documentKey);
  const contentSha256 = draftContentSha256(text);
  if (!latest) {
    return {
      documentKey,
      baseVersion: 0,
      nextVersion: 1,
      contentSha256,
      unchanged: false,
      changes: [],
      fingerprint: fingerprintOf(contentSha256, 0, []),
    };
  }
  const previous = db.prepare('SELECT raw_text FROM fragments WHERE id = ?').get(latest.fragment_id) as {
    raw_text: string;
  };
  const hunks = computeDraftHunks(previous.raw_text, text);
  const spans = liveStatementSpans(db, documentKey, latest.version);
  const changes = hunks.map((hunk) => {
    const statements = citing(spans, hunk, previous.raw_text);
    return { ...hunk, statements, defaultKind: statements.length > 0 ? null : defaultDraftChangeKind(hunk) };
  });
  return {
    documentKey,
    baseVersion: latest.version,
    nextVersion: latest.version + 1,
    contentSha256,
    unchanged: latest.content_sha256 === contentSha256,
    changes,
    fingerprint: fingerprintOf(contentSha256, latest.version, changes),
  };
}

function fingerprintOf(sha: string, version: number, changes: readonly DraftPreviewChange[]): string {
  const cited = changes.map((c) => [c.key, c.statements.map((s) => s.id).sort((x, y) => x - y)]);
  return createHash('sha256')
    .update(JSON.stringify([sha, version, cited]))
    .digest('hex')
    .slice(0, 32);
}

const MAX_CONTEXT_CHARS = 80;

function sentenceAround(text: string, start: number, end: number): [number, number] {
  let from = start;
  while (from > 0 && start - from < MAX_CONTEXT_CHARS && !isSentenceEnd(text, from - 1)) from -= 1;
  let to = end;
  while (to < text.length && to - end < MAX_CONTEXT_CHARS && !(to > start && isSentenceEnd(text, to - 1))) to += 1;
  while (to < text.length && SENTENCE_CLOSERS.includes(text[to]!)) to += 1;
  return [from, to];
}

export function draftStatementSpanError(
  db: Database,
  fragmentId: number,
  spanStart: number,
  excerptLength: number,
  corrects: unknown,
): string | null {
  const row = draftVersionForFragment(db, fragmentId);
  if (!row || row.version === 1) return null;
  const text = fragmentText(db, fragmentId);
  const spanEnd = spanStart + excerptLength;
  const span = { start: spanStart, end: spanEnd };
  const hits = parseChanges(row).filter((c) => {
    if (c.kind === 'typo') return false;
    if (c.newStart < c.newEnd) return c.newStart < spanEnd && c.newEnd > spanStart;
    return c.kind === 'correction' && pointTouches(span, c.newStart, c.oldText, text);
  });
  const outside = `excerpt is outside the changed words of version ${row.version}; read view-draft-changes and extract only those`;
  if (hits.length === 0) return outside;
  const [from, to] = sentenceAround(text, hits[0]!.newStart, hits[0]!.newEnd);
  if (spanStart < from || spanEnd > to) return outside;

  const spans = liveStatementSpans(db, row.document_key, row.version - 1);
  const previousText = fragmentText(db, row.previous_fragment_id!);
  const listed = (Array.isArray(corrects) ? corrects : [corrects]).map((v) => Number(v));
  for (const hit of hits) {
    if (hit.kind !== 'correction') continue;
    const ids = citing(spans, hit, previousText).map((s) => s.id);
    if (!ids.every((id) => listed.includes(id))) {
      return `this correction changes words cited by statements ${ids.join(', ')}; set corrects to all of them`;
    }
  }
  return null;
}

function fragmentText(db: Database, fragmentId: number): string {
  return (db.prepare('SELECT raw_text FROM fragments WHERE id = ?').get(fragmentId) as { raw_text: string }).raw_text;
}

export function viewDraftChanges(argv: string[], db: Database = getReadonlyDb()) {
  const fragmentId = Number(argv[0]);
  if (!Number.isSafeInteger(fragmentId)) throw new ChronicleInvalidInputError('fragment_id must be an integer');
  const row = draftVersionForFragment(db, fragmentId);
  if (!row) return { view: 'draft-changes', fragment_id: fragmentId, is_draft: false, changes: [] };
  return {
    view: 'draft-changes',
    fragment_id: fragmentId,
    is_draft: true,
    document_key: row.document_key,
    version: row.version,
    previous_fragment_id: row.previous_fragment_id,
    changes: (() => {
      const spans = row.version > 1 ? liveStatementSpans(db, row.document_key, row.version - 1) : [];
      const previousText = row.previous_fragment_id ? fragmentText(db, row.previous_fragment_id) : '';
      return parseChanges(row).map((c) => ({
        kind: c.kind,
        old_text: c.oldText,
        new_text: c.newText,
        span_start: c.newStart,
        span_end: c.newEnd,
        statement_ids: citing(spans, c, previousText).map((s) => s.id),
      }));
    })(),
  };
}

export const DRAFT_QUERY_OPS = {
  'view-draft-changes': (argv: string[]) => viewDraftChanges(argv),
};
