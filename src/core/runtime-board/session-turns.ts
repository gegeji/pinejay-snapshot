import { productFailure, type ProductFailure } from '../../shared/i18n/product-errors.js';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import { dirname, join } from 'node:path';

import Database from 'better-sqlite3';

import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getDb } from '../../shared/db/connection.js';
import { getSession, getSessionsByAgentGroup } from '../../shared/db/sessions.js';
import { inboundDbPath, outboundDbPath, sessionDir, sessionsBaseDir } from '../session/session-manager.js';
import { isLegitimateDbMissing } from '../../shared/util/legitimate-missing.js';
import type { SessionEvidenceReader } from '../../shared/contracts/host-service.js';
import { InvalidQueryError } from './http-errors.js';
import type { MessageRef } from '../../shared/i18n/messages.js';
import type * as Wire from '../../shared/contracts/shared/session-detail-wire.js';
import {
  attributeClaudeFiles,
  claudeTranscriptClaims,
  listClaudeTranscriptFiles,
  parseClaudeJsonlWithOffsets,
  unattributedClaudeFiles,
  type ClaudeTranscriptFile,
} from './claude-transcript.js';
import {
  canonicalRolloutName,
  cursorFileIndex,
  listRolloutFiles,
  parseRolloutJsonlWithOffsets,
  readWindowBefore,
  TranscriptCursorError,
  type ParsedTranscript,
  type TranscriptItem,
  type TranscriptReadError,
} from './transcript.js';
import { bindTraceToTurns, budgetTurnTrace, TURN_TRACE_BUDGET_BYTES } from './turn-trace.js';

const DEFAULT_TURN_LIMIT = 10;
const MAX_TURN_LIMIT = 20;
const BOUND_OUTBOUND_PER_INBOUND_LIMIT = 25;
const BOUND_OUTBOUND_TOTAL_LIMIT = 500;
const STANDALONE_OUTBOUND_LIMIT = 200;
const OUTBOUND_CONTENT_MAX_BYTES = 256 * 1024;
export const TURN_TRACE_SCAN_BUDGET_BYTES = 16 * 1024 * 1024;
const TRACE_WINDOW_BYTES = 1024 * 1024;
export const TRACE_MAX_RECORD_BYTES = 64 * 1024 * 1024;
const TRACE_BOUNDARY_SLACK_MS = 60_000;
const VISIBLE_OUTBOUND_KINDS = [
  'chat',
  'chat-sdk',
  'widget_attachment',
  'image',
  'photo',
  'file',
  'document',
  'audio',
  'voice',
  'video',
] as const;
const VISIBLE_OUTBOUND_SQL = VISIBLE_OUTBOUND_KINDS.map((kind) => `'${kind}'`).join(', ');
export const TURN_INBOUND_SQL = `(kind IN ('chat', 'chat-sdk') OR (kind = 'task' AND (status = 'failed' OR (status IN ('pending', 'processing') AND julianday(COALESCE(process_after, timestamp)) <= julianday('now')) OR (status = 'completed' AND id IN (SELECT message_id FROM temp.turn_runs)))))`;

export function loadTurnRunEvidence(inDb: Database.Database, outboundPath: string, sessionId: string): void {
  inDb.exec('CREATE TEMP TABLE IF NOT EXISTS turn_runs (message_id TEXT PRIMARY KEY)');
  inDb.exec('DELETE FROM temp.turn_runs');
  const ran: string[] = [];
  try {
    const outDb = new Database(outboundPath, { readonly: true, fileMustExist: true });
    try {
      for (const row of outDb
        .prepare("SELECT message_id FROM processing_ack WHERE status IN ('completed', 'failed')")
        .all() as Array<{ message_id: string }>)
        ran.push(row.message_id);
      for (const row of outDb
        .prepare('SELECT DISTINCT in_reply_to FROM messages_out WHERE in_reply_to IS NOT NULL')
        .all() as Array<{ in_reply_to: string }>)
        ran.push(row.in_reply_to);
    } finally {
      outDb.close();
    }
  } catch (err) {
    if (!isLegitimateDbMissing(err)) throw err;
  }
  for (const row of getDb()
    .prepare('SELECT DISTINCT task_id FROM runtime_events WHERE session_id = ? AND task_id IS NOT NULL')
    .all(sessionId) as Array<{ task_id: string }>)
    ran.push(row.task_id);
  const insert = inDb.prepare('INSERT OR IGNORE INTO temp.turn_runs (message_id) VALUES (?)');
  inDb.transaction(() => {
    for (const id of ran) insert.run(id);
  })();
}

export const TURN_TIME_SQL = `CASE WHEN kind = 'task' THEN COALESCE(process_after, timestamp) ELSE timestamp END`;
const OUTBOUND_CONTENT_SQL = `CASE WHEN length(CAST(content AS BLOB)) <= ${OUTBOUND_CONTENT_MAX_BYTES} THEN content ELSE '' END AS content,
  CASE WHEN length(CAST(content AS BLOB)) <= ${OUTBOUND_CONTENT_MAX_BYTES} THEN 0 ELSE 1 END AS content_truncated`;

export type {
  ClaudeTraceUnavailable,
  SessionClaudeTraceSummary,
  SessionInboundRow as TurnInboundRow,
  SessionOutboundRow as TurnOutboundRow,
  SessionProcessingRow as TurnProcessingRow,
  TurnTaskOutcome,
  TurnUsageRecord,
} from '../../shared/contracts/shared/session-detail-wire.js';
export type SessionTurnTrace = Wire.SessionTurnTrace<MessageRef>;
export type SessionTurn = Wire.SessionTurn<MessageRef>;
export type SessionTurnPage = Wire.SessionTurnPage<MessageRef, ProductFailure>;
type TurnInboundRow = Wire.SessionInboundRow;
type TurnOutboundRow = Wire.SessionOutboundRow;
type TurnProcessingRow = Wire.SessionProcessingRow;
type TurnTaskOutcome = Wire.TurnTaskOutcome;
type TurnUsageRecord = Wire.TurnUsageRecord;
type ReadError = SessionTurnPage['readErrors'][number];

export interface SessionTurnsOptions {
  sessionEvidenceReaders?: readonly SessionEvidenceReader[];
  inboundPathFor?: (agentGroupId: string, sessionId: string) => string;
  outboundPathFor?: (agentGroupId: string, sessionId: string) => string;
  sessionDirFor?: (agentGroupId: string, sessionId: string) => string;
  traceScanBudgetBytes?: number;
  traceMaxRecordBytes?: number;
  claudeHomeFor?: (agentGroupId: string) => string;
  groupSessionIdsFor?: (agentGroupId: string) => string[];
  cursorUnreadMax?: number;
  cursorMaxChars?: number;
}

interface TracePosition {
  f: string;
  e: number;
}

interface TurnCursorV1 {
  v: 1;
  sortTime: number;
  id: string;
  trace: TracePosition | null;
}

interface TurnCursorV2 {
  v: 2;
  sortTime: number;
  id: string;
  trace: TracePosition[];
  p?: string[];
  u: string[];
  o?: UnreadGroup;
}

type UnreadGroup = { t: number; b: string[] } | { t: number; n: number; d: string };

type TurnCursor = TurnCursorV1 | TurnCursorV2;

const CURSOR_MAX_POSITIONS = 1000;
/**
 * The longest cursor a page hands out. The panel sends it in the request URL,
 * and the Host's HTTP listener accepts 16 KiB of request line and headers in
 * all; the rest is left for the path, cookies and the browser's headers.
 */
export const CURSOR_MAX_CHARS = 12 * 1024;
const CURSOR_UNREAD_MAX = 200;
const UNREAD_GROUP_DIGEST_CHARS = 16;
const UNREAD_GROUP_BUCKETS = 16;
const GROUP_KEY_BYTES = 6;
const GROUP_CHECK_BYTES = 3;
const GROUP_CELL_CHARS = 12;
const GROUP_BUCKET_RE = new RegExp(`^(?:0|[1-9a-z][0-9a-z]{0,5}[A-Za-z0-9_-]{${GROUP_CELL_CHARS}})$`);
const UNREAD_HASH_CHARS = 8;
const UNREAD_ENTRY_RE = new RegExp(`^[A-Za-z0-9_-]{${UNREAD_HASH_CHARS}}[0-9a-z]{1,11}$`);

function pathHash(relativePath: string): string {
  return createHash('sha256').update(relativePath).digest('base64url').slice(0, UNREAD_HASH_CHARS);
}

function encodeUnread(relativePath: string, e: number): string {
  return `${pathHash(relativePath)}${e.toString(36)}`;
}

function decodeUnread(entry: string): { h: string; e: number } {
  return { h: entry.slice(0, UNREAD_HASH_CHARS), e: Number.parseInt(entry.slice(UNREAD_HASH_CHARS), 36) };
}

function unreadGroupDigest(files: readonly ClaudeTranscriptFile[]): string {
  const entries = files.map((file) => `${file.canonicalPath}\0${file.size}`).sort();
  return createHash('sha256').update(entries.join('\n')).digest('base64url').slice(0, UNREAD_GROUP_DIGEST_CHARS);
}

interface GroupCell {
  n: number;
  key: Buffer;
  check: Buffer;
}

const emptyCell = (): GroupCell => ({
  n: 0,
  key: Buffer.alloc(GROUP_KEY_BYTES),
  check: Buffer.alloc(GROUP_CHECK_BYTES),
});

function groupCheck(key: Buffer): Buffer {
  return createHash('sha256').update(key).digest().subarray(0, GROUP_CHECK_BYTES);
}

function groupKey(file: ClaudeTranscriptFile): { key: Buffer; bucket: number } {
  const key = createHash('sha256').update(`${file.canonicalPath}\0${file.size}`).digest().subarray(0, GROUP_KEY_BYTES);
  return { key, bucket: key[0] % UNREAD_GROUP_BUCKETS };
}

function xorInto(target: Buffer, value: Buffer): void {
  for (let i = 0; i < target.length; i += 1) target[i] ^= value[i];
}

function groupCells(files: readonly ClaudeTranscriptFile[]): GroupCell[] {
  const cells = Array.from({ length: UNREAD_GROUP_BUCKETS }, emptyCell);
  for (const file of files) {
    const { key, bucket } = groupKey(file);
    cells[bucket].n += 1;
    xorInto(cells[bucket].key, key);
    xorInto(cells[bucket].check, groupCheck(key));
  }
  return cells;
}

function encodeCell(cell: GroupCell): string {
  if (cell.n === 0) return '0';
  return `${cell.n.toString(36)}${Buffer.concat([cell.key, cell.check]).toString('base64url')}`;
}

function decodeCell(entry: string): GroupCell {
  if (entry === '0') return emptyCell();
  const bytes = Buffer.from(entry.slice(-GROUP_CELL_CHARS), 'base64url');
  return {
    n: Number.parseInt(entry.slice(0, -GROUP_CELL_CHARS), 36),
    key: bytes.subarray(0, GROUP_KEY_BYTES),
    check: bytes.subarray(GROUP_KEY_BYTES),
  };
}

function validUnreadGroup(value: unknown): boolean {
  const group = value as { t?: unknown; b?: unknown; n?: unknown; d?: unknown } | null;
  if (typeof group !== 'object' || group === null || typeof group.t !== 'number' || !Number.isFinite(group.t)) {
    return false;
  }
  if (group.b !== undefined) {
    return (
      Array.isArray(group.b) &&
      group.b.length === UNREAD_GROUP_BUCKETS &&
      group.b.every((entry) => typeof entry === 'string' && GROUP_BUCKET_RE.test(entry))
    );
  }
  return (
    Number.isSafeInteger(group.n) &&
    (group.n as number) > 0 &&
    typeof group.d === 'string' &&
    new RegExp(`^[A-Za-z0-9_-]{${UNREAD_GROUP_DIGEST_CHARS}}$`).test(group.d)
  );
}

function encodeCursor(cursor: TurnCursorV2): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function validPosition(value: unknown, prefixed: boolean): boolean {
  const position = value as Partial<TracePosition> | null;
  return (
    typeof position === 'object' &&
    position !== null &&
    typeof position.f === 'string' &&
    position.f.length > 0 &&
    (!prefixed || /^(codex|claude):./.test(position.f)) &&
    Number.isSafeInteger(position.e) &&
    (position.e ?? -1) >= 0
  );
}

function validHashedEntries(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= CURSOR_MAX_POSITIONS &&
    value.every(
      (entry) =>
        typeof entry === 'string' && UNREAD_ENTRY_RE.test(entry) && Number.isSafeInteger(decodeUnread(entry).e),
    )
  );
}

function encodeBoundedCursor(
  base: Omit<TurnCursorV2, 'p'>,
  claude: readonly string[],
  maxChars: number,
): { cursor: string; dropped: number } {
  const build = (count: number) => encodeCursor({ ...base, ...(count > 0 ? { p: claude.slice(0, count) } : {}) });
  let kept = Math.min(claude.length, CURSOR_MAX_POSITIONS);
  let cursor = build(kept);
  if (cursor.length > maxChars) {
    let low = 0;
    let high = kept - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (build(mid).length <= maxChars) low = mid;
      else high = mid - 1;
    }
    kept = low;
    cursor = build(kept);
  }
  return { cursor, dropped: claude.length - kept };
}

function decodeCursor(value: string | null): TurnCursor | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (typeof parsed.sortTime !== 'number' || !Number.isFinite(parsed.sortTime) || typeof parsed.id !== 'string') {
      throw new Error('shape');
    }
    if (parsed.v === 1) {
      if (parsed.trace !== null && !validPosition(parsed.trace, false)) throw new Error('shape');
      return parsed as unknown as TurnCursorV1;
    }
    if (
      parsed.v !== 2 ||
      !Array.isArray(parsed.trace) ||
      parsed.trace.length > CURSOR_MAX_POSITIONS ||
      !parsed.trace.every((position) => validPosition(position, true)) ||
      (parsed.p !== undefined && !validHashedEntries(parsed.p)) ||
      !validHashedEntries(parsed.u) ||
      (parsed.o !== undefined && !validUnreadGroup(parsed.o))
    ) {
      throw new Error('shape');
    }
    return parsed as unknown as TurnCursorV2;
  } catch {
    throw new InvalidQueryError('turn cursor is invalid');
  }
}

function parseLimit(raw: string | null): number {
  if (raw === null || raw === '') return DEFAULT_TURN_LIMIT;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
    throw new InvalidQueryError(`'limit' must be a positive integer (got ${JSON.stringify(raw)})`);
  }
  return Math.min(n, MAX_TURN_LIMIT);
}

function julianToMs(julian: number): number {
  return (julian - 2440587.5) * 86_400_000;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function emptyPage(session: SessionTurnPage['session'], readErrors: ReadError[] = []): SessionTurnPage {
  return {
    session,
    totalTurns: session ? 0 : null,
    turns: [],
    standalone: [],
    processing: [],
    outboundTruncated: false,
    trace: { files: [], encryptedReasoning: 0, unbound: [], omittedUnbound: 0, readErrors: [], claude: null },
    hasMore: false,
    nextCursor: null,
    readErrors,
  };
}

interface LedgerRow {
  usage_uuid: string;
  turn_id: string;
  created_at: string;
  provider: string | null;
  model_id: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
  cost_estimated: number;
  usage_json: string | null;
}

function reasoningFromUsageJson(raw: string | null): { provider: string | null; reasoning: number | null } {
  if (!raw) return { provider: null, reasoning: null };
  try {
    const parsed = JSON.parse(raw) as { provider?: unknown; breakdown?: unknown };
    const breakdown = Array.isArray(parsed.breakdown) ? parsed.breakdown : [];
    const reasoning = breakdown.find(
      (row): row is { key: string; value: number } =>
        typeof row === 'object' &&
        row !== null &&
        (row as { key?: unknown }).key === 'reasoning_output_tokens' &&
        typeof (row as { value?: unknown }).value === 'number',
    );
    return {
      provider: typeof parsed.provider === 'string' ? parsed.provider : null,
      reasoning: reasoning ? reasoning.value : null,
    };
  } catch {
    return { provider: null, reasoning: null };
  }
}

export function turnUsageFromLedger(row: Omit<LedgerRow, 'turn_id'>): TurnUsageRecord {
  const parsed = reasoningFromUsageJson(row.usage_json);
  return {
    usageUuid: row.usage_uuid,
    createdAt: row.created_at,
    provider: row.provider ?? parsed.provider,
    modelId: row.model_id,
    tokensIn: row.tokens_in,
    tokensOut: row.tokens_out,
    cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    newInputTokens:
      row.tokens_in === null || (row.cache_read_tokens === null && row.cache_write_tokens === null)
        ? null
        : Math.max(0, row.tokens_in - (row.cache_read_tokens ?? 0) - (row.cache_write_tokens ?? 0)),
    reasoningTokens: parsed.reasoning,
    costUsd: row.cost_usd,
    costEstimated: row.cost_estimated === 1,
  };
}

export function readTaskOutcomes(sessionId: string, taskIds: string[]): Map<string, TurnTaskOutcome> {
  const rows = getDb()
    .prepare(
      `SELECT task_id, detail_json FROM runtime_events
        WHERE session_id = ? AND kind = 'task.outcome'
          AND task_id IN (${taskIds.map(() => '?').join(',')})
        ORDER BY occurred_at ASC, id ASC`,
    )
    .all(sessionId, ...taskIds) as Array<{ task_id: string; detail_json: string }>;
  const out = new Map<string, TurnTaskOutcome>();
  for (const row of rows) {
    let detail: Record<string, unknown>;
    try {
      detail = JSON.parse(row.detail_json) as Record<string, unknown>;
    } catch {
      continue;
    }
    const artifacts = Array.isArray(detail.artifacts) ? (detail.artifacts as Array<{ type?: unknown }>) : [];
    const status = detail.outcomeStatus;
    out.set(row.task_id, {
      status:
        status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'unknown' ? status : null,
      empty: detail.empty === true,
      durationMs: typeof detail.durationMs === 'number' ? detail.durationMs : null,
      filesChanged: artifacts.filter((artifact) => artifact.type === 'file_changed').length,
      messagesSent: artifacts.filter((artifact) => artifact.type === 'message_sent').length,
    });
  }
  return out;
}

function readTurnUsage(sessionId: string, turnIds: string[]): Map<string, TurnUsageRecord[]> {
  const byTurn = new Map<string, TurnUsageRecord[]>();
  if (turnIds.length === 0) return byTurn;
  const rows = getDb()
    .prepare(
      `SELECT usage_uuid, turn_id, created_at, provider, model_id, tokens_in, tokens_out,
              cache_read_tokens, cache_write_tokens, cost_usd, cost_estimated, usage_json
         FROM usage_turns
        WHERE session_id = ? AND turn_id IN (${turnIds.map(() => '?').join(',')})
        ORDER BY created_at ASC, id ASC`,
    )
    .all(sessionId, ...turnIds) as LedgerRow[];
  for (const row of rows) {
    const list = byTurn.get(row.turn_id) ?? [];
    list.push(turnUsageFromLedger(row));
    byTurn.set(row.turn_id, list);
  }
  return byTurn;
}

function recordStartBefore(path: string, end: number): { start: number; bytesRead: number } {
  const fd = openSync(path, 'r');
  try {
    let to = end - 1;
    let bytesRead = 0;
    const buf = Buffer.alloc(TRACE_WINDOW_BYTES);
    while (to > 0) {
      const from = Math.max(0, to - TRACE_WINDOW_BYTES);
      const length = readSync(fd, buf, 0, to - from, from);
      bytesRead += length;
      const newline = buf.subarray(0, length).lastIndexOf(0x0a);
      if (newline !== -1) return { start: from + newline + 1, bytesRead };
      to = from;
    }
    return { start: 0, bytesRead };
  } finally {
    closeSync(fd);
  }
}

function readRange(path: string, start: number, end: number): string {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(end - start);
    const length = readSync(fd, buf, 0, end - start, start);
    return buf.subarray(0, length).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function firstLineTimestampMs(content: string): number | null {
  let from = 0;
  for (let attempt = 0; attempt < 5 && from < content.length; attempt += 1) {
    const newline = content.indexOf('\n', from);
    const line = content.slice(from, newline === -1 ? content.length : newline).trim();
    from = newline === -1 ? content.length : newline + 1;
    if (!line) continue;
    try {
      const timestamp = (JSON.parse(line) as { timestamp?: unknown }).timestamp;
      const ms = typeof timestamp === 'string' ? Date.parse(timestamp) : Number.NaN;
      if (Number.isFinite(ms)) return ms;
    } catch {}
  }
  return null;
}

interface TraceTimeline {
  key: string;
  prefix: 'codex:' | 'claude:';
  files: Array<{ path: string; name: string; relativePath: string; source: string; size: number }>;
  parse: (content: string, source: string) => ParsedTranscript & { offsets: number[] };
  label: (index: number) => string;
  failure: 'session_trace_read_failed' | 'session_claude_trace_unreadable';
}

interface TimelineStart {
  timeline: TraceTimeline;
  fileIndex: number;
  e: number;
}

interface TimelineScan {
  start: TimelineStart;
  items: TranscriptItem[];
  positions: TracePosition[];
  readErrors: TranscriptReadError[];
  encryptedReasoning: number;
  usedFiles: number[];
  exhausted: boolean;
}

interface ScanBudget {
  remaining: number;
  oversizeAllowance: number;
  maxRecordBytes: number;
}

interface ScannedTrace {
  items: TranscriptItem[];
  positions: TracePosition[];
  timelineOf: number[];
  timelines: TimelineStart[];
  files: string[];
  encryptedReasoning: number;
  readErrors: TranscriptReadError[];
  budgetExhausted: boolean;
}

function scanTimeline(start: TimelineStart, boundaryMs: number | null, budget: ScanBudget): TimelineScan {
  const { timeline } = start;
  const files = timeline.files;
  let fileIndex = start.fileIndex;
  const chunks: Array<{ fileIndex: number; start: number; parts: string[] }> = [];
  const readErrors: TranscriptReadError[] = [];
  let done = false;
  let reachedEnd = false;
  let chunk = { fileIndex, start: start.e, parts: [] as string[] };
  let skippedRecords = 0;
  const failure = () => productFailure(timeline.failure, {});
  while (!done && budget.remaining > 0) {
    const file = files[chunk.fileIndex];
    let window;
    try {
      window = readWindowBefore(file.path, chunk.start, Math.min(TRACE_WINDOW_BYTES, budget.remaining));
    } catch (err) {
      readErrors.push({ source: file.name, failure: failure(), message: errorText(err) });
      window = { content: '', start: 0, bytesRead: 0 };
    }
    if (!window.content && window.start !== 0 && window.bytesRead > 0) {
      try {
        const record = recordStartBefore(file.path, chunk.start);
        const length = chunk.start - record.start;
        if (length <= budget.oversizeAllowance) {
          budget.oversizeAllowance -= length;
          window = { content: readRange(file.path, record.start, chunk.start), start: record.start, bytesRead: 0 };
        } else {
          skippedRecords += 1;
          window = { content: '', start: record.start, bytesRead: 0 };
        }
      } catch (err) {
        readErrors.push({ source: file.name, failure: failure(), message: errorText(err) });
        window = { content: '', start: 0, bytesRead: 0 };
      }
    }
    budget.remaining -= window.bytesRead;
    if (window.content) chunk.parts.unshift(window.content);
    chunk.start = window.start;
    const earliest = window.content ? firstLineTimestampMs(window.content) : null;
    if (boundaryMs !== null && earliest !== null && earliest < boundaryMs) done = true;
    if (chunk.start === 0 || done) {
      chunks.unshift(chunk);
      if (!done) {
        if (chunk.fileIndex === 0) {
          reachedEnd = true;
          done = true;
        } else {
          fileIndex = chunk.fileIndex - 1;
          chunk = { fileIndex, start: files[fileIndex].size, parts: [] };
        }
      }
    }
  }
  if (!done) chunks.unshift(chunk);

  if (skippedRecords > 0) {
    readErrors.push({
      source: files[chunk.fileIndex].name,
      failure: failure(),
      message: `${skippedRecords} trace record(s) larger than ${budget.maxRecordBytes} bytes were skipped`,
    });
  }
  const result: TimelineScan = {
    start,
    items: [],
    positions: [],
    readErrors,
    encryptedReasoning: 0,
    usedFiles: [],
    exhausted: !done && !reachedEnd,
  };
  for (const part of chunks) {
    if (part.parts.length === 0) continue;
    const file = files[part.fileIndex];
    result.usedFiles.push(part.fileIndex);
    const parsed = timeline.parse(part.parts.join(''), file.source);
    result.encryptedReasoning += parsed.skipped.encryptedReasoning;
    result.readErrors.push(...parsed.readErrors);
    parsed.items.forEach((item, index) => {
      result.items.push(item);
      result.positions.push({ f: `${timeline.prefix}${file.relativePath}`, e: part.start + parsed.offsets[index] });
    });
  }
  return result;
}

function mergeTimelines(scans: TimelineScan[]): Pick<ScannedTrace, 'items' | 'positions' | 'timelineOf'> {
  const effective = scans.map((scan) => {
    const times: number[] = [];
    let last = Number.NEGATIVE_INFINITY;
    for (const item of scan.items) {
      const ms = item.timestamp ? Date.parse(item.timestamp) : Number.NaN;
      if (Number.isFinite(ms)) last = ms;
      times.push(last);
    }
    return times;
  });
  const heads = scans.map(() => 0);
  const merged: Pick<ScannedTrace, 'items' | 'positions' | 'timelineOf'> = { items: [], positions: [], timelineOf: [] };
  for (;;) {
    let pick = -1;
    for (let index = 0; index < scans.length; index += 1) {
      if (heads[index] >= scans[index].items.length) continue;
      if (pick < 0 || effective[index][heads[index]] < effective[pick][heads[pick]]) pick = index;
    }
    if (pick < 0) return merged;
    const at = heads[pick]++;
    merged.items.push(scans[pick].items[at]);
    merged.positions.push(scans[pick].positions[at]);
    merged.timelineOf.push(pick);
  }
}

function scanTraceBackward(
  starts: TimelineStart[],
  boundaryMs: number | null,
  budgetBytes: number,
  maxRecordBytes: number = TRACE_MAX_RECORD_BYTES,
): ScannedTrace {
  const budget: ScanBudget = { remaining: budgetBytes, oversizeAllowance: maxRecordBytes, maxRecordBytes };
  const scans: TimelineScan[] = [];
  for (const start of starts) {
    if (budget.remaining <= 0) {
      scans.push({
        start,
        items: [],
        positions: [],
        readErrors: [],
        encryptedReasoning: 0,
        usedFiles: [],
        exhausted: true,
      });
      continue;
    }
    scans.push(scanTimeline(start, boundaryMs, budget));
  }
  const merged = mergeTimelines(scans);
  return {
    ...merged,
    timelines: starts,
    files: scans.flatMap((scan) =>
      scan.usedFiles.sort((a, b) => a - b).map((index) => scan.start.timeline.label(index)),
    ),
    encryptedReasoning: scans.reduce((sum, scan) => sum + scan.encryptedReasoning, 0),
    readErrors: scans.flatMap((scan) => scan.readErrors),
    budgetExhausted: scans.some((scan) => scan.exhausted),
  };
}

function codexTimeline(dir: string): TraceTimeline | null {
  const rollouts = listRolloutFiles(dir);
  if (rollouts.length === 0) return null;
  return {
    key: 'codex',
    prefix: 'codex:',
    files: rollouts.map((file) => ({
      path: file.path,
      name: file.name,
      relativePath: file.relativePath,
      source: join(dirname(file.relativePath), file.canonicalName),
      size: file.size,
    })),
    parse: parseRolloutJsonlWithOffsets,
    label: (index) => rollouts[index].name,
    failure: 'session_trace_read_failed',
  };
}

function claudeTimeline(file: ClaudeTranscriptFile): TraceTimeline {
  return {
    key: `claude:${file.relativePath}`,
    prefix: 'claude:',
    files: [
      {
        path: file.path,
        name: file.name,
        relativePath: file.relativePath,
        source: `claude:${file.canonicalPath}`,
        size: file.size,
      },
    ],
    parse: parseClaudeJsonlWithOffsets,
    label: () => file.relativePath,
    failure: 'session_claude_trace_unreadable',
  };
}

function defaultClaudeHome(agentGroupId: string): string {
  return join(sessionsBaseDir(), agentGroupId, '.claude-shared');
}

function defaultGroupSessionIds(agentGroupId: string): string[] {
  return getSessionsByAgentGroup(agentGroupId).map((row) => row.id);
}

function timelineStarts(
  codex: TraceTimeline | null,
  claude: TraceTimeline[],
  claudeFiles: readonly ClaudeTranscriptFile[],
  cursor: TurnCursor | null,
  boundaryMs: number | null,
  unreadMax: number,
): { starts: TimelineStart[]; unread: string[]; unreadGroup?: UnreadGroup; readErrors: TranscriptReadError[] } {
  const starts: TimelineStart[] = [];
  const skipped: Array<{ index: number; e: number }> = [];
  const readErrors: TranscriptReadError[] = [];
  const positions = cursor?.v === 2 ? cursor.trace : [];

  if (codex) {
    const fromCursor: TracePosition | null | 'done' =
      cursor === null
        ? null
        : cursor.v === 1
          ? cursor.trace
          : (positions.find((position) => position.f.startsWith('codex:')) ?? 'done');
    if (fromCursor === null) {
      starts.push({ timeline: codex, fileIndex: codex.files.length - 1, e: codex.files.at(-1)!.size });
    } else if (fromCursor !== 'done') {
      const f = cursor?.v === 2 ? fromCursor.f.slice('codex:'.length) : fromCursor.f;
      let fileIndex: number;
      try {
        fileIndex = cursorFileIndex(
          codex.files.map((file) => ({ ...file, canonicalName: canonicalRolloutName(file.name) })),
          { f },
        );
      } catch (err) {
        if (err instanceof TranscriptCursorError) throw new InvalidQueryError(err.message);
        throw err;
      }
      if (fromCursor.e > codex.files[fileIndex].size)
        throw new InvalidQueryError('turn cursor is beyond the rollout end');
      starts.push({ timeline: codex, fileIndex, e: fromCursor.e });
    }
  }

  const hashes = claudeFiles.map((file) => ({
    path: pathHash(file.relativePath),
    canonical: pathHash(file.canonicalPath),
  }));
  const find = (matches: (index: number) => { exact: boolean; canonical: boolean }, e: number): number => {
    const exact = claudeFiles.findIndex((file, index) => matches(index).exact && file.size >= e);
    if (exact >= 0) return exact;
    return claudeFiles.findIndex(
      (file, index) => matches(index).canonical && file.name.includes('.rotated-') && file.size >= e,
    );
  };
  const lost = () =>
    readErrors.push({
      source: 'claude',
      failure: productFailure('session_claude_trace_unreadable', {}),
      message: 'the Claude record this page continues from is no longer available',
    });
  const claudeStarts: Array<TimelineStart & { mtimeMs: number }> = [];
  const named = new Set<number>();
  const startAt = (index: number, e: number, skippable: boolean) => {
    if (named.has(index)) return;
    named.add(index);
    const file = claudeFiles[index];
    if (skippable && boundaryMs !== null && file.mtimeMs < boundaryMs) {
      skipped.push({ index, e });
      return;
    }
    claudeStarts.push({ timeline: claude[index], fileIndex: 0, e, mtimeMs: file.mtimeMs });
  };
  for (const position of positions) {
    if (!position.f.startsWith('claude:')) continue;
    const relativePath = position.f.slice('claude:'.length);
    const canonical = `${relativePath.replace(/\.jsonl(?:\.rotated-\d+)?$/, '')}.jsonl`;
    const index = find(
      (at) => ({
        exact: claudeFiles[at].relativePath === relativePath,
        canonical: claudeFiles[at].canonicalPath === canonical,
      }),
      position.e,
    );
    if (index < 0) lost();
    else startAt(index, position.e, false);
  }
  const hashed = (entries: readonly string[], skippable: boolean) => {
    for (const entry of entries) {
      const { h, e } = decodeUnread(entry);
      const index = find((at) => ({ exact: hashes[at].path === h, canonical: hashes[at].canonical === h }), e);
      if (index < 0) lost();
      else startAt(index, e, skippable);
    }
  };
  hashed(cursor?.v === 2 ? (cursor.p ?? []) : [], false);
  hashed(cursor?.v === 2 ? cursor.u : [], true);
  const group = cursor?.v === 2 ? cursor.o : undefined;
  if (group) {
    const members = claudeFiles.flatMap((file, index) => (!named.has(index) && file.mtimeMs <= group.t ? [index] : []));
    if (!('b' in group)) {
      if (members.length !== group.n || unreadGroupDigest(members.map((index) => claudeFiles[index])) !== group.d) {
        lost();
      } else {
        for (const index of members) startAt(index, claudeFiles[index].size, true);
      }
    } else {
      const byBucket = Array.from({ length: UNREAD_GROUP_BUCKETS }, () => [] as Array<{ index: number; key: Buffer }>);
      for (const index of members) {
        const { key, bucket } = groupKey(claudeFiles[index]);
        byBucket[bucket].push({ index, key });
      }
      group.b.forEach((entry, bucket) => {
        const here = byBucket[bucket];
        const diff = decodeCell(entry);
        const n = diff.n - here.length;
        const key = Buffer.from(diff.key);
        const check = Buffer.from(diff.check);
        for (const member of here) {
          xorInto(key, member.key);
          xorInto(check, groupCheck(member.key));
        }
        const startAll = (except?: Buffer) => {
          for (const member of here) {
            if (!except?.equals(member.key)) startAt(member.index, claudeFiles[member.index].size, true);
          }
        };
        const single = Math.abs(n) === 1 && groupCheck(key).equals(check);
        if (n === 0 && key.every((byte) => byte === 0) && check.every((byte) => byte === 0)) {
          startAll();
        } else if (single && n === 1) {
          startAll();
          const touched = claudeFiles.findIndex(
            (file, index) => !named.has(index) && file.mtimeMs > group.t && groupKey(file).key.equals(key),
          );
          if (touched >= 0) startAt(touched, claudeFiles[touched].size, true);
          else lost();
        } else if (single && here.some((member) => member.key.equals(key))) {
          startAll(key);
        } else {
          lost();
        }
      });
    }
  }
  if (cursor === null) claudeFiles.forEach((file, index) => startAt(index, file.size, true));
  claudeStarts.sort((a, b) => b.mtimeMs - a.mtimeMs);
  starts.push(...claudeStarts.map(({ mtimeMs: _mtimeMs, ...start }) => start));

  const whole = skipped
    .filter(({ index, e }) => e === claudeFiles[index].size)
    .sort((a, b) => claudeFiles[b.index].mtimeMs - claudeFiles[a.index].mtimeMs);
  let groupT: number | undefined;
  const room = unreadMax - (skipped.length - whole.length);
  if (skipped.length > unreadMax && whole.length > 0) groupT = claudeFiles[whole[Math.max(room, 0)].index].mtimeMs;
  const inGroup = (index: number) => groupT !== undefined && claudeFiles[index].mtimeMs <= groupT;
  const unread = skipped
    .filter(({ index, e }) => !(inGroup(index) && e === claudeFiles[index].size))
    .map(({ index, e }) => encodeUnread(claudeFiles[index].relativePath, e));
  const grouped = whole.filter(({ index }) => inGroup(index)).map(({ index }) => claudeFiles[index]);
  const unreadGroup = groupT === undefined ? undefined : { t: groupT, b: groupCells(grouped).map(encodeCell) };
  return { starts, unread, unreadGroup, readErrors };
}

interface InboundWithKey extends TurnInboundRow {
  sort_time: number;
}

function compareKey(a: { sort_time: number; id: string }, b: { sort_time: number; id: string }): number {
  if (a.sort_time !== b.sort_time) return a.sort_time - b.sort_time;
  return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
}

export function querySessionTurns(
  sessionId: string,
  params: URLSearchParams,
  options: SessionTurnsOptions = {},
): SessionTurnPage {
  if (!sessionId) throw new InvalidQueryError('sessionId is required');
  const limit = parseLimit(params.get('limit'));
  const cursor = decodeCursor(params.get('cursor')?.trim() || null);
  const session = getSession(sessionId);
  if (!session) return emptyPage(null);
  const ag = getAgentGroup(session.agent_group_id);
  const sessionRef = { id: session.id, agentGroupId: session.agent_group_id };
  if (!ag) {
    return emptyPage(sessionRef, [
      {
        source: 'inbound',
        message: 'agent group is unavailable',
        failure: productFailure('session_read_failed', {}),
      },
    ]);
  }

  const inboundPath = (options.inboundPathFor ?? inboundDbPath)(ag.id, session.id);
  const outboundPath = (options.outboundPathFor ?? outboundDbPath)(ag.id, session.id);
  const readErrors: ReadError[] = [];
  const failure = productFailure('session_conversation_read_failed', {});

  let selected: InboundWithKey[] = [];
  let totalTurns: number | null = null;
  let inDb: Database.Database | null = null;
  try {
    inDb = new Database(inboundPath, { readonly: true, fileMustExist: true });
  } catch (err) {
    if (!isLegitimateDbMissing(err)) readErrors.push({ source: 'inbound', failure, message: errorText(err) });
  }
  try {
    if (inDb) {
      loadTurnRunEvidence(inDb, outboundPath, session.id);
      totalTurns = (
        inDb.prepare(`SELECT COUNT(*) AS n FROM messages_in WHERE ${TURN_INBOUND_SQL}`).get() as {
          n: number;
        }
      ).n;
      selected = (
        inDb
          .prepare(
            `SELECT id, seq, kind, ${TURN_TIME_SQL} AS timestamp, status, content, channel_type, turn_id, series_id, recurrence,
                    COALESCE(julianday(${TURN_TIME_SQL}), 0) AS sort_time
               FROM messages_in
              WHERE ${TURN_INBOUND_SQL}
                AND (@sortTime IS NULL
                     OR COALESCE(julianday(${TURN_TIME_SQL}), 0) < @sortTime
                     OR (COALESCE(julianday(${TURN_TIME_SQL}), 0) = @sortTime AND id < @id))
              ORDER BY sort_time DESC, id DESC
              LIMIT @limit`,
          )
          .all({ sortTime: cursor?.sortTime ?? null, id: cursor?.id ?? '', limit }) as InboundWithKey[]
      ).reverse();
    } else {
      totalTurns = 0;
    }

    const dir = (options.sessionDirFor ?? sessionDir)(ag.id, session.id);
    const codex = codexTimeline(dir);
    const claudeFiles = listClaudeTranscriptFiles((options.claudeHomeFor ?? defaultClaudeHome)(ag.id));
    const groupSessionIds = (options.groupSessionIdsFor ?? defaultGroupSessionIds)(ag.id);
    const claims = claudeTranscriptClaims(outboundPath);
    const attribution = attributeClaudeFiles(claudeFiles, claims, groupSessionIds.length);
    const claudeTimelines = attribution.files.map(claudeTimeline);
    const olderExists = (key: { sort_time: number; id: string } | undefined): boolean =>
      Boolean(
        inDb &&
        key &&
        inDb
          .prepare(
            `SELECT 1 FROM messages_in
                WHERE ${TURN_INBOUND_SQL}
                  AND (COALESCE(julianday(${TURN_TIME_SQL}), 0) < @sortTime
                       OR (COALESCE(julianday(${TURN_TIME_SQL}), 0) = @sortTime AND id < @id))
                LIMIT 1`,
          )
          .get({ sortTime: key.sort_time, id: key.id }),
      );
    const traceReadErrors: TranscriptReadError[] = [];
    let unreadClaude: string[] = [];
    let unreadClaudeGroup: UnreadGroup | undefined;
    const scan = (boundary: number | null): ScannedTrace => {
      const starts = timelineStarts(
        codex,
        claudeTimelines,
        attribution.files,
        cursor,
        boundary,
        options.cursorUnreadMax ?? CURSOR_UNREAD_MAX,
      );
      traceReadErrors.splice(0, traceReadErrors.length, ...starts.readErrors);
      unreadClaude = starts.unread;
      unreadClaudeGroup = starts.unreadGroup;
      try {
        return scanTraceBackward(
          starts.starts,
          boundary,
          options.traceScanBudgetBytes ?? TURN_TRACE_SCAN_BUDGET_BYTES,
          options.traceMaxRecordBytes ?? TRACE_MAX_RECORD_BYTES,
        );
      } catch (err) {
        readErrors.push({
          source: 'trace',
          failure: productFailure('session_trace_read_failed', {}),
          message: errorText(err),
        });
        return {
          items: [],
          positions: [],
          timelineOf: [],
          timelines: starts.starts,
          files: [],
          encryptedReasoning: 0,
          readErrors: [],
          budgetExhausted: false,
        };
      }
    };
    const bind = (rows: InboundWithKey[], trace: ScannedTrace) =>
      bindTraceToTurns(
        rows.map((row) => ({
          id: row.id,
          seq: row.seq,
          taskDueMs: row.kind === 'task' ? julianToMs(row.sort_time) : null,
        })),
        trace.items,
        (index) => String(trace.timelineOf[index]),
      );
    const boundaryFor = (rows: InboundWithKey[]): number | null =>
      rows[0] && olderExists(rows[0]) ? julianToMs(rows[0].sort_time) - TRACE_BOUNDARY_SLACK_MS : null;

    let boundaryMs = boundaryFor(selected);
    let scanned = scan(boundaryMs);
    let binding = bind(selected, scanned);
    if (inDb && binding.foreignEnvelopeIds.length > 0 && selected.length > 0) {
      const ids = binding.foreignEnvelopeIds.slice(0, 100);
      const placeholders = ids.map(() => '?').join(',');
      const members = (
        inDb
          .prepare(
            `SELECT id, COALESCE(julianday(${TURN_TIME_SQL}), 0) AS sort_time
               FROM messages_in
              WHERE ${TURN_INBOUND_SQL}
                AND (id IN (${placeholders}) OR CAST(seq AS TEXT) IN (${placeholders}))`,
          )
          .all(...ids, ...ids) as Array<{ id: string; sort_time: number }>
      ).filter((row) => compareKey(row, selected[0]) < 0);
      const earliest = members.sort(compareKey)[0];
      if (earliest) {
        const between = inDb
          .prepare(
            `SELECT id, seq, kind, ${TURN_TIME_SQL} AS timestamp, status, content, channel_type, turn_id, series_id, recurrence,
                    COALESCE(julianday(${TURN_TIME_SQL}), 0) AS sort_time
               FROM messages_in
              WHERE ${TURN_INBOUND_SQL}
                AND (COALESCE(julianday(${TURN_TIME_SQL}), 0) > @lowTime
                     OR (COALESCE(julianday(${TURN_TIME_SQL}), 0) = @lowTime AND id >= @lowId))
                AND (COALESCE(julianday(${TURN_TIME_SQL}), 0) < @highTime
                     OR (COALESCE(julianday(${TURN_TIME_SQL}), 0) = @highTime AND id < @highId))
              ORDER BY sort_time DESC, id DESC
              LIMIT ${MAX_TURN_LIMIT}`,
          )
          .all({
            lowTime: earliest.sort_time,
            lowId: earliest.id,
            highTime: selected[0].sort_time,
            highId: selected[0].id,
          }) as InboundWithKey[];
        if (between.length > 0) {
          selected = [...between, ...selected].sort(compareKey);
          boundaryMs = boundaryFor(selected);
          scanned = scan(boundaryMs);
          binding = bind(selected, scanned);
        }
      }
    }
    const oldest = selected[0];
    const hasMore = selected.length > 0 ? olderExists(oldest) : false;

    const ordinal: number[] = [];
    const counts = scanned.timelines.map(() => 0);
    for (const timeline of scanned.timelineOf) ordinal.push(counts[timeline]++);
    const firstOwned = new Map<number, number>();
    for (const indices of binding.byInbound.values()) {
      for (const index of indices) {
        const timeline = scanned.timelineOf[index];
        const known = firstOwned.get(timeline);
        if (known === undefined || ordinal[index] < ordinal[known]) firstOwned.set(timeline, index);
      }
    }
    const nextTrace: TracePosition[] = [];
    const nextOrdinal = new Map<number, number>();
    scanned.timelines.forEach((start, timeline) => {
      let index = firstOwned.get(timeline) ?? -1;
      if (index < 0 && boundaryMs !== null) {
        index = scanned.items.findIndex((item, at) => {
          if (scanned.timelineOf[at] !== timeline) return false;
          const ms = item.timestamp ? Date.parse(item.timestamp) : Number.NaN;
          return Number.isFinite(ms) && ms >= boundaryMs!;
        });
      }
      const position =
        index >= 0
          ? scanned.positions[index]
          : { f: `${start.timeline.prefix}${start.timeline.files[start.fileIndex].relativePath}`, e: start.e };
      if (index >= 0) nextOrdinal.set(timeline, ordinal[index]);
      const atStart =
        position.e === 0 && position.f === `${start.timeline.prefix}${start.timeline.files[0].relativePath}`;
      if (!atStart) nextTrace.push(position);
    });
    const unboundIndices = binding.unbound.filter((index) => {
      const next = nextOrdinal.get(scanned.timelineOf[index]);
      return !hasMore || next === undefined || ordinal[index] >= next;
    });
    const unbound = budgetTurnTrace(
      unboundIndices.map((index) => scanned.items[index]),
      TURN_TRACE_BUDGET_BYTES,
    );

    const inboundIds = selected.map((row) => row.id);
    let boundOutbound: TurnOutboundRow[] = [];
    let standalone: TurnOutboundRow[] = [];
    let processing: TurnProcessingRow[] = [];
    let outboundTruncated = false;
    try {
      const outDb = new Database(outboundPath, { readonly: true, fileMustExist: true });
      try {
        if (inboundIds.length > 0) {
          const ranked = outDb
            .prepare(
              `WITH ranked AS (
                 SELECT id, in_reply_to, timestamp, kind, ${OUTBOUND_CONTENT_SQL}, channel_type,
                        ROW_NUMBER() OVER (
                          PARTITION BY in_reply_to
                          ORDER BY COALESCE(julianday(timestamp), 0) DESC, id DESC
                        ) AS rank_no
                   FROM messages_out
                  WHERE in_reply_to IN (${inboundIds.map(() => '?').join(',')})
               )
               SELECT * FROM ranked
                WHERE rank_no <= ${BOUND_OUTBOUND_PER_INBOUND_LIMIT + 1}
                ORDER BY COALESCE(julianday(timestamp), 0) DESC, id DESC
                LIMIT ${BOUND_OUTBOUND_TOTAL_LIMIT + 1}`,
            )
            .all(...inboundIds) as Array<
            Omit<TurnOutboundRow, 'delivery_status' | 'delivered_at'> & { rank_no: number }
          >;
          outboundTruncated =
            ranked.length > BOUND_OUTBOUND_TOTAL_LIMIT ||
            ranked.some((row) => row.rank_no > BOUND_OUTBOUND_PER_INBOUND_LIMIT || row.content_truncated === 1);
          boundOutbound = ranked
            .filter((row) => row.rank_no <= BOUND_OUTBOUND_PER_INBOUND_LIMIT)
            .slice(0, BOUND_OUTBOUND_TOTAL_LIMIT)
            .map(({ rank_no: _rankNo, ...row }) => ({ ...row, delivery_status: null, delivered_at: null }));
          processing = outDb
            .prepare(
              `SELECT message_id, status, status_changed FROM processing_ack
                WHERE message_id IN (${inboundIds.map(() => '?').join(',')})
                ORDER BY status_changed DESC`,
            )
            .all(...inboundIds) as TurnProcessingRow[];
        }
        const standaloneRows = outDb
          .prepare(
            `SELECT id, in_reply_to, timestamp, kind, ${OUTBOUND_CONTENT_SQL}, channel_type
               FROM messages_out
              WHERE in_reply_to IS NULL
                AND kind IN (${VISIBLE_OUTBOUND_SQL})
                AND (@lower IS NULL OR COALESCE(julianday(timestamp), 0) > @lower)
                AND (@upper IS NULL OR COALESCE(julianday(timestamp), 0) <= @upper)
              ORDER BY COALESCE(julianday(timestamp), 0) DESC, id DESC
              LIMIT ${STANDALONE_OUTBOUND_LIMIT + 1}`,
          )
          .all({ lower: hasMore && oldest ? oldest.sort_time : null, upper: cursor?.sortTime ?? null }) as Array<
          Omit<TurnOutboundRow, 'delivery_status' | 'delivered_at'>
        >;
        outboundTruncated =
          outboundTruncated ||
          standaloneRows.length > STANDALONE_OUTBOUND_LIMIT ||
          standaloneRows.some((row) => row.content_truncated === 1);
        standalone = standaloneRows
          .slice(0, STANDALONE_OUTBOUND_LIMIT)
          .reverse()
          .map((row) => ({ ...row, delivery_status: null, delivered_at: null }));
      } finally {
        outDb.close();
      }
    } catch (err) {
      if (!isLegitimateDbMissing(err)) readErrors.push({ source: 'outbound', failure, message: errorText(err) });
    }

    const allOutbound = [...boundOutbound, ...standalone];
    if (inDb && allOutbound.length > 0) {
      try {
        const deliveries = inDb
          .prepare(
            `SELECT message_out_id, status, delivered_at FROM delivered
              WHERE message_out_id IN (${allOutbound.map(() => '?').join(',')})`,
          )
          .all(...allOutbound.map((row) => row.id)) as Array<{
          message_out_id: string;
          status: string;
          delivered_at: string;
        }>;
        const byId = new Map(deliveries.map((row) => [row.message_out_id, row]));
        for (const row of allOutbound) {
          row.delivery_status = byId.get(row.id)?.status ?? null;
          row.delivered_at = byId.get(row.id)?.delivered_at ?? null;
        }
      } catch (err) {
        if (!isLegitimateDbMissing(err)) readErrors.push({ source: 'inbound', failure, message: errorText(err) });
      }
    }

    const turnIds = selected.flatMap((row) => (row.turn_id ? [row.turn_id] : []));
    if (turnIds.length > 0) {
      for (const reader of options.sessionEvidenceReaders ?? []) {
        try {
          const evidence = reader.read(session.id, turnIds);
          for (const row of selected) {
            row.turnEvidence =
              evidence.find((turn) => turn.turnId === row.turn_id && turn.messageId === row.id) ?? row.turnEvidence;
          }
        } catch (err) {
          readErrors.push({ source: 'central', failure, message: `${reader.name}: ${errorText(err)}` });
        }
      }
    }
    let usageByTurn = new Map<string, TurnUsageRecord[]>();
    try {
      usageByTurn = readTurnUsage(session.id, turnIds);
    } catch (err) {
      readErrors.push({ source: 'central', failure, message: errorText(err) });
    }

    const taskIds = selected.filter((row) => row.kind === 'task').map((row) => row.id);
    if (taskIds.length > 0) {
      try {
        const outcomes = readTaskOutcomes(session.id, taskIds);
        for (const row of selected) if (row.kind === 'task') row.taskOutcome = outcomes.get(row.id) ?? null;
      } catch (err) {
        readErrors.push({ source: 'central', failure, message: errorText(err) });
      }
    }

    const firstNumber =
      inDb && oldest
        ? (
            inDb
              .prepare(
                `SELECT COUNT(*) AS n FROM messages_in
                  WHERE ${TURN_INBOUND_SQL}
                    AND (COALESCE(julianday(${TURN_TIME_SQL}), 0) < @sortTime
                         OR (COALESCE(julianday(${TURN_TIME_SQL}), 0) = @sortTime AND id <= @id))`,
              )
              .get({ sortTime: oldest.sort_time, id: oldest.id }) as { n: number }
          ).n
        : 1;
    const repliesByInbound = new Map<string, TurnOutboundRow[]>();
    for (const row of boundOutbound) {
      const list = repliesByInbound.get(row.in_reply_to!) ?? [];
      list.push(row);
      repliesByInbound.set(row.in_reply_to!, list);
    }
    const turns: SessionTurn[] = selected.map(({ sort_time: _sortTime, ...row }, index) => {
      const owned = (binding.byInbound.get(row.id) ?? []).map((itemIndex) => scanned.items[itemIndex]);
      const budgeted = budgetTurnTrace(owned);
      const envelopeSeen = owned.some(
        (item) => item.semantic?.type === 'message_envelope' && item.kind === 'user_message',
      );
      return {
        number: firstNumber + index,
        inbound: row,
        outbound: (repliesByInbound.get(row.id) ?? []).sort((a, b) => (a.timestamp < b.timestamp ? -1 : 1)),
        mergedInto: binding.mergedInto.get(row.id) ?? null,
        trace: {
          items: budgeted.items,
          omittedItems: budgeted.omittedItems,
          partial: scanned.budgetExhausted && !envelopeSeen && !binding.mergedInto.has(row.id),
          unavailable: null,
        },
        usage: row.turn_id ? (usageByTurn.get(row.turn_id) ?? []) : [],
      };
    });

    const claudeGaps = turns.filter(
      (turn) =>
        turn.usage.some((usage) => usage.provider === 'claude') &&
        !turn.trace.partial &&
        !turn.mergedInto &&
        !(binding.byInbound.get(turn.inbound.id) ?? []).some((index) =>
          scanned.items[index].source?.startsWith('claude:'),
        ),
    );
    let unattributed = 0;
    if (claudeGaps.length > 0 && !attribution.singleSession) {
      const groupClaims = new Set(claims);
      for (const id of groupSessionIds) {
        if (id === session.id) continue;
        for (const claim of claudeTranscriptClaims((options.outboundPathFor ?? outboundDbPath)(ag.id, id))) {
          groupClaims.add(claim);
        }
      }
      const times = claudeGaps.flatMap((turn) => [
        Date.parse(turn.inbound.timestamp),
        ...turn.usage.map((usage) => Date.parse(usage.createdAt)),
      ]);
      const finite = times.filter(Number.isFinite);
      if (finite.length > 0) {
        unattributed = unattributedClaudeFiles(
          claudeFiles,
          groupClaims,
          Math.min(...finite) - TRACE_BOUNDARY_SLACK_MS,
          Math.max(...finite) + TRACE_BOUNDARY_SLACK_MS,
        ).length;
      }
    }
    for (const turn of claudeGaps)
      turn.trace.unavailable = unattributed > 0 ? 'claude_unattributed' : 'claude_unreadable';

    let nextCursor: string | null = null;
    if (hasMore && oldest && boundaryMs !== null) {
      const mtimeOf = new Map(attribution.files.map((file) => [file.relativePath, file.mtimeMs]));
      const claudePositions = nextTrace
        .filter((position) => position.f.startsWith('claude:'))
        .map((position) => ({ relativePath: position.f.slice('claude:'.length), e: position.e }))
        .sort((a, b) => (mtimeOf.get(b.relativePath) ?? 0) - (mtimeOf.get(a.relativePath) ?? 0));
      const bounded = encodeBoundedCursor(
        {
          v: 2,
          sortTime: oldest.sort_time,
          id: oldest.id,
          trace: nextTrace.filter((position) => !position.f.startsWith('claude:')),
          u: unreadClaude,
          ...(unreadClaudeGroup ? { o: unreadClaudeGroup } : {}),
        },
        claudePositions.map(({ relativePath, e }) => encodeUnread(relativePath, e)),
        options.cursorMaxChars ?? CURSOR_MAX_CHARS,
      );
      nextCursor = bounded.cursor;
      if (bounded.dropped > 0) {
        traceReadErrors.push({
          source: 'claude',
          failure: productFailure('session_claude_trace_unreadable', {}),
          message: `${bounded.dropped} Claude record file(s) read part way do not fit the page cursor; their older records cannot be shown`,
        });
      }
    }
    const hasClaude =
      attribution.files.length > 0 ||
      claims.size > 0 ||
      turns.some((turn) => turn.usage.some((usage) => usage.provider === 'claude'));

    return {
      session: sessionRef,
      totalTurns,
      turns,
      standalone,
      processing,
      outboundTruncated,
      trace: {
        files: scanned.files,
        encryptedReasoning: scanned.encryptedReasoning,
        unbound: unbound.items,
        omittedUnbound: unbound.omittedItems,
        readErrors: [...traceReadErrors, ...scanned.readErrors],
        claude: hasClaude ? { files: attribution.files.length, missing: attribution.missing, unattributed } : null,
      },
      hasMore,
      nextCursor,
      readErrors,
    };
  } finally {
    inDb?.close();
  }
}
