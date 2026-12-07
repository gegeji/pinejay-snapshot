import { pageEntitiesView, type EntityLookup } from './page-entities.js';
import { createHash } from 'node:crypto';

import type Database from 'better-sqlite3';

import { recordRuntimeEvent, type RecordRuntimeEventInput } from '../../shared/db/runtime-events.js';
import { log } from '../../shared/log.js';
import { citationsById, displayNumbers, readPage, type CitationRow } from './store.js';

export const WRITEBACK_SETTING = 'NANOCLAW_WIKI_MEMORY_WRITEBACK';
export const WRITEBACK_QUIET_MS = 5 * 60_000;
export const WRITEBACK_PAGES_PER_TICK = 3;
export const WRITEBACK_ENTITY_SCAN_MS = 10 * 60_000;

export function entitiesDigest(db: Database.Database, pageId: string, entities: EntityLookup | null): string {
  const shown = pageEntitiesView(db, pageId, entities).map((entity) => [entity.name, entity.note]);
  return createHash('sha256').update(JSON.stringify(shown)).digest('hex').slice(0, 32);
}
const RETRY_FIRST_MS = 60_000;
const RETRY_MAX_MS = 60 * 60_000;
const MAX_QUOTE_CHARS = 2000;
const PART_CHARS = 29_000;

export const WIKI_MEMORY_LABEL = '百科页';
export const PAGE_ENTITIES_HEADING = '相关的人和事';
export const WIKI_MEMORY_SOURCE = 'nanoclaw-wiki';

export function pageMemoryLabel(pageId: string): string {
  return `wiki-page:${pageId}`;
}

function uuidFrom(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex');
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function pageMemoryId(pageId: string): string {
  return uuidFrom(`pinejay-wiki-page:${pageId}`);
}

export function pageMemoryIds(pageId: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) =>
    index === 0 ? pageMemoryId(pageId) : uuidFrom(`pinejay-wiki-page:${pageId}#part-${index + 1}`),
  );
}

export interface WikiMemoryCli {
  available(): boolean;
  show(memoryId: string): Promise<{ labels: string[] } | null>;
  upsert(input: { memoryId: string; title: string; content: string; labels: string[] }): Promise<void>;
  remove(memoryId: string): Promise<void>;
}

export interface WritebackSettings {
  on: boolean;
}

export function writebackSettingsFrom(settings: { get(key: string): string | undefined }): () => WritebackSettings {
  return () => {
    const value = settings.get(WRITEBACK_SETTING)?.trim().toLowerCase();
    return { on: !(value === '0' || value === 'false' || value === 'off') };
  };
}

type ExportStatus = 'written' | 'removed' | 'failed';

interface ExportRow {
  page_id: string;
  memory_id: string | null;
  page_version: number | null;
  status: ExportStatus;
  failures: number;
  next_attempt_at: string | null;
  parts: number;
  failed_version: number | null;
}

export class WikiMemoryCliError extends Error {
  constructor(
    message: string,
    readonly missingCli = false,
  ) {
    super(message);
  }
}

type Operation = 'write' | 'remove';
type FailureReason = 'cli-failed' | 'missing-cli' | 'label-mismatch' | 'render-failed' | 'rejected';

function refusedContent(message: string): boolean {
  return /\breturned (?:400|413|422)\b/.test(message);
}

function quote(text: string): string {
  const trimmed = text.trim();
  const cut = trimmed.length > MAX_QUOTE_CHARS ? `${trimmed.slice(0, MAX_QUOTE_CHARS)}…` : trimmed;
  return cut
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

type QuotedTurn = { role?: unknown; author?: unknown; text?: unknown; timestamp?: unknown };

function quotedTurns(row: CitationRow): QuotedTurn[] {
  try {
    const parsed = JSON.parse(row.quoted) as unknown;
    return Array.isArray(parsed) ? (parsed as QuotedTurn[]) : [];
  } catch {
    return [];
  }
}

function externalTime(timestamp: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(timestamp);
  if (!match) return timestamp;
  return `${match[1]} ${match[2]}${timestamp.endsWith('Z') ? ' UTC' : ''}`;
}

function quotedSource(row: CitationRow): string {
  if (row.kind === 'unsourced') return `尚无出处：${row.quoted}`;
  if (row.kind === 'conversation') {
    return quotedTurns(row)
      .map((turn) => {
        const who = turn.role === 'user' ? '用户' : '助手';
        const at = typeof turn.timestamp === 'string' ? `（${turn.timestamp.slice(0, 10)}）` : '';
        return quote(`${who}${at}：${typeof turn.text === 'string' ? turn.text : ''}`);
      })
      .join('\n>\n');
  }
  if (row.kind === 'external') {
    return quotedTurns(row)
      .map((turn) => {
        const author = typeof turn.author === 'string' ? turn.author.trim() : '';
        const who = author || (turn.role === 'user' ? '用户' : '助手');
        const at = typeof turn.timestamp === 'string' ? `（${externalTime(turn.timestamp)}）` : '';
        return quote(`${who}${at}：${typeof turn.text === 'string' ? turn.text : ''}`);
      })
      .join('\n>\n');
  }
  const note = row.status === 'changed' ? '原文已变，下面是引用时保存的一段。\n\n' : '';
  return `${note}${quote(row.quoted)}`;
}

function markers(numbers: number[]): string {
  return numbers.map((n) => `[${n}]`).join('');
}

export function renderPageMarkdown(
  db: Database.Database,
  pageId: string,
  entities: EntityLookup | null = null,
): { title: string; markdown: string; version: number } | null {
  const view = readPage(db, pageId);
  if (!view) return null;
  const title = view.subtitle ? `${view.title}（${view.subtitle}）` : view.title;
  const lines: string[] = [`# ${title}`, ''];
  lines.push(
    `主题百科页，页面编号 ${view.id}，第 ${view.version} 版，更新于 ${view.updatedAt.slice(0, 10)}。方括号里是出处编号，所引原文在页末。`,
    '',
  );
  const used = new Set<string>();
  for (const section of view.sections) {
    if (section.heading) lines.push(`## ${section.heading}`, '');
    for (const paragraph of section.paragraphs) {
      let text = '';
      let pending: number[] = [];
      for (const segment of paragraph.segments) {
        if ('text' in segment) {
          text += markers(pending) + segment.text;
          pending = [];
        } else if (segment.citation) {
          used.add(segment.citation.id);
          if (pending[pending.length - 1] !== segment.citation.number) pending.push(segment.citation.number);
        }
      }
      lines.push(text + markers(pending), '');
    }
  }
  if (view.questions.length > 0) {
    lines.push('## 讨论中提出的问题', '');
    for (const question of view.questions) {
      question.citations.forEach((citation) => used.add(citation.id));
      const answer = question.answered ? `答：${question.answer ?? ''}` : '当时没有答出。';
      const numbers = [...new Set(question.citations.map((citation) => citation.number))];
      lines.push(`- ${question.askedOn}：${question.question} ${answer}${markers(numbers)}`);
    }
    lines.push('');
  }
  const linked = pageEntitiesView(db, view.id, entities);
  if (linked.length > 0) {
    lines.push(`## ${PAGE_ENTITIES_HEADING}`, '');
    for (const entity of linked) lines.push(`- ${entity.name}：${entity.note}`);
    lines.push('');
  }
  const rows = [...citationsById(db, view.id).values()];
  const numbers = displayNumbers(rows);
  const bySource = new Map<number, CitationRow[]>();
  for (const row of rows.filter((candidate) => used.has(candidate.id)).sort((a, b) => a.number - b.number)) {
    const n = numbers.get(row.id)!;
    bySource.set(n, [...(bySource.get(n) ?? []), row]);
  }
  if (bySource.size > 0) {
    lines.push('## 出处', '');
    for (const [n, sourceRows] of [...bySource.entries()].sort((a, b) => a[0] - b[0])) {
      lines.push(`[${n}] ${sourceRows[0]!.title}`, '');
      for (const row of sourceRows) lines.push(quotedSource(row), '');
    }
  }
  return { title, markdown: `${lines.join('\n').trimEnd()}\n`, version: view.version };
}

function splitAtLines(text: string, limit: number): string[] {
  const pieces: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    let end = Math.min(limit, remaining.length);
    if (end < remaining.length) {
      const newline = remaining.lastIndexOf('\n', end - 1);
      if (newline > 0) end = newline + 1;
      else if (/[\uD800-\uDBFF]/.test(remaining[end - 1]!)) end -= 1;
    }
    pieces.push(remaining.slice(0, end));
    remaining = remaining.slice(end);
  }
  return pieces;
}

export function memoryParts(
  pageId: string,
  rendered: { title: string; markdown: string; version: number },
): { title: string; content: string }[] {
  if (rendered.markdown.length <= PART_CHARS) return [{ title: rendered.title, content: rendered.markdown }];
  const pieces = splitAtLines(rendered.markdown, PART_CHARS);
  return pieces.map((piece, index) => {
    const part = `第 ${index + 1}/${pieces.length} 部分`;
    const note = `（主题百科页，页面编号 ${pageId}，第 ${rendered.version} 版的${part}；页面太长，分成 ${pieces.length} 条记忆。）`;
    const heading = index === 0 ? '' : `# ${rendered.title}（${part}）\n\n`;
    return { title: `${rendered.title}（${part}）`, content: `${heading}${note}\n\n${piece.trimEnd()}\n` };
  });
}

export interface MemoryWriteback {
  tick(now: Date): Promise<void>;
}

export function createMemoryWriteback(deps: {
  db: () => Database.Database;
  settings: () => WritebackSettings;
  cli: WikiMemoryCli;
  recordEvent?: (input: RecordRuntimeEventInput) => void;
  entities?: () => EntityLookup | null;
}): MemoryWriteback {
  const recordEvent = deps.recordEvent ?? recordRuntimeEvent;
  let running: Promise<void> | null = null;
  let nextEntityScanAt = 0;

  const exportRow = (db: Database.Database, pageId: string) =>
    db.prepare('SELECT * FROM memory_exports WHERE page_id = ?').get(pageId) as ExportRow | undefined;

  const saveSuccess = (
    db: Database.Database,
    pageId: string,
    values: { memoryId: string | null; version: number | null; status: ExportStatus; parts: number },
    now: Date,
  ) => {
    db.prepare(
      `INSERT INTO memory_exports (page_id, memory_id, page_version, status, failures, next_attempt_at, error, written_at, updated_at, parts, failed_version)
       VALUES (@pageId, @memoryId, @version, @status, 0, NULL, NULL, @at, @at, @parts, NULL)
       ON CONFLICT(page_id) DO UPDATE SET memory_id = @memoryId, page_version = @version, status = @status,
         failures = 0, next_attempt_at = NULL, error = NULL, written_at = @at, updated_at = @at,
         parts = @parts, failed_version = NULL`,
    ).run({
      pageId,
      memoryId: values.memoryId,
      version: values.version,
      status: values.status,
      parts: values.parts,
      at: now.toISOString(),
    });
  };

  const saveFailure = (
    db: Database.Database,
    pageId: string,
    operation: Operation,
    reason: FailureReason,
    error: string,
    now: Date,
    attempt: { version: number | null; parts: number } = { version: null, parts: 0 },
  ) => {
    const previous = exportRow(db, pageId);
    const sameTry = operation === 'remove' || (previous?.failed_version ?? null) === attempt.version;
    const failures = (sameTry ? (previous?.failures ?? 0) : 0) + 1;
    const wait = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** (failures - 1));
    const next = reason === 'rejected' ? null : new Date(now.getTime() + wait).toISOString();
    db.prepare(
      `INSERT INTO memory_exports (page_id, memory_id, page_version, status, failures, next_attempt_at, error, updated_at, parts, failed_version)
       VALUES (@pageId, NULL, NULL, 'failed', @failures, @next, @error, @at, @parts, @version)
       ON CONFLICT(page_id) DO UPDATE SET status = 'failed', failures = @failures, next_attempt_at = @next,
         error = @error, updated_at = @at, parts = MAX(parts, @parts), failed_version = @version`,
    ).run({
      pageId,
      failures,
      next,
      error: error.slice(0, 1000),
      at: now.toISOString(),
      parts: attempt.parts,
      version: attempt.version,
    });
    log.warn('Wiki memory writeback failed', { pageId, operation, reason, failures });
    recordEvent({
      severity: 'warn',
      summary: `百科页写回记忆库失败（${operation === 'write' ? '写入' : '删除'}）：${pageId}`,
      detail: {
        kind: 'wiki.memory-writeback-failed',
        pageId,
        pageVersion: attempt.version,
        operation,
        reason,
        error: error.slice(0, 1000),
        failures,
      },
    });
  };

  const owned = async (pageId: string, memoryId: string): Promise<'absent' | 'ours' | 'foreign'> => {
    const current = await deps.cli.show(memoryId);
    if (!current) return 'absent';
    return current.labels.includes(WIKI_MEMORY_LABEL) && current.labels.includes(pageMemoryLabel(pageId))
      ? 'ours'
      : 'foreign';
  };

  const failureOf = (err: unknown, operation: Operation | 'lookup'): { reason: FailureReason; error: string } => {
    if (err instanceof WikiMemoryCliError) {
      if (err.missingCli) return { reason: 'missing-cli', error: err.message };
      if (operation === 'write' && refusedContent(err.message)) return { reason: 'rejected', error: err.message };
      return { reason: 'cli-failed', error: err.message };
    }
    return { reason: 'cli-failed', error: err instanceof Error ? err.message : String(err) };
  };

  const writePage = async (db: Database.Database, pageId: string, now: Date) => {
    const memoryId = pageMemoryId(pageId);
    let rendered: ReturnType<typeof renderPageMarkdown>;
    try {
      rendered = renderPageMarkdown(db, pageId, deps.entities?.() ?? null);
    } catch (err) {
      saveFailure(db, pageId, 'write', 'render-failed', err instanceof Error ? err.message : String(err), now);
      return;
    }
    if (!rendered) return;
    const parts = memoryParts(pageId, rendered);
    const earlier = exportRow(db, pageId)?.parts ?? 0;
    const ids = pageMemoryIds(pageId, Math.max(parts.length, earlier));
    const attempt = (reached: number) => ({ version: rendered.version, parts: reached });
    let reached = 0;
    let operation: Operation | 'lookup' = 'lookup';
    try {
      for (const [index, part] of parts.entries()) {
        reached = index + 1;
        operation = 'lookup';
        if ((await owned(pageId, ids[index]!)) === 'foreign') {
          saveFailure(
            db,
            pageId,
            'write',
            'label-mismatch',
            `memory ${ids[index]} lacks the wiki page labels; not overwritten`,
            now,
            attempt(index),
          );
          return;
        }
        operation = 'write';
        await deps.cli.upsert({
          memoryId: ids[index]!,
          title: part.title,
          content: part.content,
          labels: [WIKI_MEMORY_LABEL, pageMemoryLabel(pageId)],
        });
      }
      operation = 'remove';
      for (const id of ids.slice(parts.length)) {
        const state = await owned(pageId, id);
        if (state === 'foreign') {
          saveFailure(
            db,
            pageId,
            'write',
            'label-mismatch',
            `memory ${id} lacks the wiki page labels; not deleted`,
            now,
            attempt(reached),
          );
          return;
        }
        if (state === 'ours') await deps.cli.remove(id);
      }
    } catch (err) {
      const failure = failureOf(err, operation);
      saveFailure(db, pageId, 'write', failure.reason, failure.error, now, attempt(reached));
      return;
    }
    saveSuccess(db, pageId, { memoryId, version: rendered.version, status: 'written', parts: parts.length }, now);
    db.prepare('UPDATE memory_exports SET entities_digest = ? WHERE page_id = ?').run(
      entitiesDigest(db, pageId, deps.entities?.() ?? null),
      pageId,
    );
    recordEvent({
      severity: 'info',
      summary: `百科页已写回记忆库：${pageId}`,
      detail: {
        kind: 'wiki.memory-written',
        pageId,
        operation: 'write',
        memoryId,
        pageVersion: rendered.version,
        parts: parts.length,
      },
    });
  };

  const removePage = async (db: Database.Database, row: ExportRow, now: Date) => {
    const memoryId = row.memory_id ?? pageMemoryId(row.page_id);
    const ids = [memoryId, ...pageMemoryIds(row.page_id, Math.max(1, row.parts)).slice(1)];
    try {
      for (const id of ids) {
        const state = await owned(row.page_id, id);
        if (state === 'foreign') {
          saveFailure(
            db,
            row.page_id,
            'remove',
            'label-mismatch',
            `memory ${id} lacks the wiki page labels; not deleted`,
            now,
          );
          return;
        }
        if (state === 'ours') await deps.cli.remove(id);
      }
    } catch (err) {
      const failure = failureOf(err, 'remove');
      saveFailure(db, row.page_id, 'remove', failure.reason, failure.error, now);
      return;
    }
    saveSuccess(db, row.page_id, { memoryId: null, version: null, status: 'removed', parts: 0 }, now);
    recordEvent({
      severity: 'info',
      summary: `已从记忆库删除被删百科页的写回：${row.page_id}`,
      detail: { kind: 'wiki.memory-written', pageId: row.page_id, operation: 'remove', memoryId, pageVersion: null },
    });
  };

  const run = async (now: Date) => {
    const db = deps.db();
    const at = now.toISOString();
    const settled = new Date(now.getTime() - WRITEBACK_QUIET_MS).toISOString();
    const removals = db
      .prepare(
        `SELECT e.* FROM memory_exports e JOIN pages p ON p.id = e.page_id
         WHERE p.status = 'deleted' AND e.status != 'removed'
           AND (e.next_attempt_at IS NULL OR e.next_attempt_at <= ?)
         ORDER BY e.updated_at LIMIT ?`,
      )
      .all(at, WRITEBACK_PAGES_PER_TICK) as ExportRow[];
    for (const row of removals) {
      if (!deps.settings().on) return;
      await removePage(db, row, now);
    }
    const writes = db
      .prepare(
        `SELECT p.id FROM pages p LEFT JOIN memory_exports e ON e.page_id = p.id
         WHERE p.status = 'active' AND p.updated_at <= ?
           AND (e.page_id IS NULL OR e.page_version IS NULL OR e.page_version < p.version OR e.status = 'removed')
           AND (e.page_id IS NULL OR e.status != 'failed' OR e.failed_version < p.version OR e.next_attempt_at <= ?)
         ORDER BY p.updated_at LIMIT ?`,
      )
      .all(settled, at, Math.max(0, WRITEBACK_PAGES_PER_TICK - removals.length)) as { id: string }[];
    for (const { id } of writes) {
      if (!deps.settings().on) return;
      await writePage(db, id, now);
    }
    let budget = WRITEBACK_PAGES_PER_TICK - removals.length - writes.length;
    if (budget <= 0 || now.getTime() < nextEntityScanAt) return;
    nextEntityScanAt = now.getTime() + WRITEBACK_ENTITY_SCAN_MS;
    const lookup = deps.entities?.() ?? null;
    const linked = db
      .prepare(
        `SELECT DISTINCT e.page_id, e.entities_digest FROM memory_exports e
         JOIN pages p ON p.id = e.page_id
         WHERE p.status = 'active' AND e.status = 'written'
           AND (EXISTS (SELECT 1 FROM page_entities pe WHERE pe.page_id = e.page_id) OR e.entities_digest IS NOT NULL)
         ORDER BY e.written_at`,
      )
      .all() as { page_id: string; entities_digest: string | null }[];
    for (const row of linked) {
      if (budget <= 0) {
        nextEntityScanAt = 0;
        return;
      }
      if (!deps.settings().on) return;
      const digest = entitiesDigest(db, row.page_id, lookup);
      if (row.entities_digest === digest) continue;
      if (row.entities_digest === null && digest === entitiesDigest(db, row.page_id, null)) {
        db.prepare('UPDATE memory_exports SET entities_digest = ? WHERE page_id = ?').run(digest, row.page_id);
        continue;
      }
      await writePage(db, row.page_id, now);
      budget -= 1;
    }
  };

  return {
    tick(now) {
      if (running || !deps.settings().on || !deps.cli.available()) return running ?? Promise.resolve();
      running = run(now)
        .catch((err: unknown) => log.warn('Wiki memory writeback tick failed', { err }))
        .finally(() => {
          running = null;
        });
      return running;
    },
  };
}
