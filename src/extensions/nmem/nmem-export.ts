import { execFile } from 'child_process';
import { promisify } from 'util';

import type Database from 'better-sqlite3';

import { getDb } from '../../shared/db/connection.js';
import { getMessagingGroup } from '../../shared/db/messaging-groups.js';
import { log } from '../../shared/log.js';
import { nmemApiUrl, nmemAuthHeaders, nmemBin, nmemCliEnv } from './nmem-cli.js';
import { nmemSettings } from './host-context.js';
import { resolveNmemPolicy } from './nmem-policy.js';
import type { Session } from '../../shared/types.js';
import { redactValue } from '../../shared/contracts/shared/secret-redact.js';

const execFileAsync = promisify(execFile);

const SOURCE_TAG = 'nanoclaw';
const PROBE_TTL_MS = 90_000;
const CHUNK_MAX_MESSAGES = 50;
const CHUNK_MAX_BYTES = 200_000;
const PUSH_TIMEOUT_MS = 60_000;

export function isNmemExportEnabled(): boolean {
  return nmemSettings.get().get('NMEM_EXPORT_ENABLED', { source: 'process' }) !== '0';
}

function nmemSpace(policySpace?: string | null): string | null {
  const s = policySpace?.trim() || nmemSettings.get().get('NMEM_EXPORT_SPACE', { source: 'process' })?.trim();
  return s ? s : null;
}

let probeCache: { at: number; ok: boolean } | null = null;

export async function probeNmem(now = Date.now()): Promise<boolean> {
  if (probeCache && now - probeCache.at < PROBE_TTL_MS) return probeCache.ok;
  let ok: boolean;
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetch(`${nmemApiUrl()}/health`, { headers: nmemAuthHeaders(), signal: controller.signal });
      ok = res.ok;
    } finally {
      clearTimeout(t);
    }
  } catch {
    ok = false;
  }
  probeCache = { at: now, ok };
  return ok;
}

export function cachedNmemAvailability(now = Date.now()): boolean | null {
  if (!probeCache || now - probeCache.at >= PROBE_TTL_MS) return null;
  return probeCache.ok;
}

export function _setProbeCacheForTest(entry: { at: number; ok: boolean } | null): void {
  probeCache = entry;
}

export interface CursorPosition {
  inSeq: number;
  outSeq: number;
}

export interface SeqMessage {
  seq: number;
  source: 'in' | 'out';
  order: number;
  role: 'user' | 'assistant';
  content: string;
  positionAfter: CursorPosition;
}

interface TranscriptRow {
  seq: number;
  timestamp?: string;
  content: string;
  hostSent?: boolean;
}

export interface ResetBoundary {
  order: number;
  positionAfter: CursorPosition;
  outSeq: number;
}

export interface MessageBatch {
  messages: SeqMessage[];
  position: CursorPosition;
  resetBoundaries: ResetBoundary[];
  maxOrder: number;
  maxSeq: number;
  resetSeqs: number[];
}

export function extractInboundText(contentJson: string): string | null {
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(contentJson) as Record<string, unknown>;
  } catch {
    return null;
  }
  const text = typeof obj.text === 'string' ? obj.text.trim() : '';
  if (!text) return null;

  const author = obj.author as { fullName?: string; userName?: string; isMe?: boolean } | undefined;
  const isSelf = author?.isMe === true || obj.isFromMe === true;
  const sender = (
    author?.fullName ||
    author?.userName ||
    (typeof obj.sender === 'string' ? obj.sender : '') ||
    ''
  ).trim();

  return !isSelf && sender ? `${sender}: ${text}` : text;
}

export function extractOutboundText(contentJson: string): string | null {
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(contentJson) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (obj.operation || obj.action) return null;
  if (typeof obj.text === 'string' && obj.text.trim()) return obj.text.trim();
  if (obj.card) {
    const fb = typeof obj.fallbackText === 'string' ? obj.fallbackText.trim() : '';
    return fb || null;
  }
  return null;
}

export function isSessionResetMarker(contentJson: string): boolean {
  try {
    const obj = JSON.parse(contentJson) as Record<string, unknown>;
    return obj.sessionReset === true;
  } catch {
    return false;
  }
}

export function buildMessages(
  inRows: TranscriptRow[],
  outRows: TranscriptRow[],
  basePosition: CursorPosition = { inSeq: 0, outSeq: 0 },
): MessageBatch {
  type RawEvent = TranscriptRow & { source: 'in' | 'out'; timestampMs: number };
  const events: RawEvent[] = [
    ...inRows.map((row) => ({
      ...row,
      source: 'in' as const,
      timestampMs: row.timestamp ? Date.parse(row.timestamp) : Number.NaN,
    })),
    ...outRows.map((row) => ({
      ...row,
      source: 'out' as const,
      timestampMs: row.timestamp ? Date.parse(row.timestamp) : Number.NaN,
    })),
  ];
  events.sort((a, b) => {
    const aHasTime = Number.isFinite(a.timestampMs);
    const bHasTime = Number.isFinite(b.timestampMs);
    if (aHasTime && bHasTime && a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs;
    if ((!aHasTime || !bHasTime) && a.seq !== b.seq) return a.seq - b.seq;
    if (a.source !== b.source) return a.source === 'in' ? -1 : 1;
    return a.seq - b.seq;
  });

  const position = { ...basePosition };
  const messages: SeqMessage[] = [];
  const resetBoundaries: ResetBoundary[] = [];

  for (let order = 0; order < events.length; order++) {
    const event = events[order];
    if (event.source === 'in') position.inSeq = Math.max(position.inSeq, event.seq);
    else position.outSeq = Math.max(position.outSeq, event.seq);

    const positionAfter = { ...position };
    if (event.source === 'out' && isSessionResetMarker(event.content)) {
      resetBoundaries.push({ order, positionAfter, outSeq: event.seq });
    }
    const fromUser = event.source === 'in' && event.hostSent !== true;
    const text = fromUser ? extractInboundText(event.content) : extractOutboundText(event.content);
    if (text) {
      messages.push({
        seq: event.seq,
        source: event.source,
        order,
        role: fromUser ? 'user' : 'assistant',
        content: text,
        positionAfter,
      });
    }
  }
  return {
    messages,
    position,
    resetBoundaries,
    maxOrder: events.length - 1,
    maxSeq: Math.max(position.inSeq, position.outSeq),
    resetSeqs: resetBoundaries.map((boundary) => boundary.outSeq),
  };
}

export function buildMissingThreadRepairBatch(
  inRows: TranscriptRow[],
  outRows: TranscriptRow[],
  currentEpoch: number,
): MessageBatch & { rewindPosition: CursorPosition; rewindSeq: number } {
  const full = buildMessages(inRows, outRows);
  const boundary = currentEpoch === 0 ? undefined : full.resetBoundaries[currentEpoch - 1];
  if (currentEpoch > 0 && boundary === undefined) {
    throw new Error(
      `nmem export repair cannot locate clear boundary for epoch ${currentEpoch} (${full.resetBoundaries.length} found)`,
    );
  }
  const rewindPosition = boundary?.positionAfter ?? { inSeq: 0, outSeq: 0 };
  const rewindOrder = boundary?.order ?? -1;
  const resetBoundaries = full.resetBoundaries.filter((candidate) => candidate.order > rewindOrder);
  return {
    ...full,
    messages: full.messages.filter((message) => message.order > rewindOrder),
    resetBoundaries,
    resetSeqs: resetBoundaries.map((candidate) => candidate.outSeq),
    rewindPosition,
    rewindSeq: Math.max(rewindPosition.inSeq, rewindPosition.outSeq),
  };
}

export interface EpochSegment {
  epoch: number;
  messages: SeqMessage[];
}

export function segmentByEpoch(messages: SeqMessage[], resetOrders: number[], baseEpoch: number): EpochSegment[] {
  if (messages.length === 0) return [];
  const bounds = [...resetOrders].sort((a, b) => a - b);
  const segments: EpochSegment[] = [];
  let epoch = baseEpoch;
  let cur: SeqMessage[] = [];
  let bi = 0;
  for (const m of messages) {
    while (bi < bounds.length && bounds[bi] < m.order) {
      if (cur.length > 0) {
        segments.push({ epoch, messages: cur });
        cur = [];
      }
      epoch += 1;
      bi += 1;
    }
    cur.push(m);
  }
  if (cur.length > 0) segments.push({ epoch, messages: cur });
  return segments;
}

function resetsAtOrBelow(resetOrders: number[], order: number): number {
  let n = 0;
  for (const r of resetOrders) if (r <= order) n += 1;
  return n;
}

export function threadIdForEpoch(sessionId: string, epoch: number): string {
  return epoch <= 0 ? sessionId : `${sessionId}#${epoch}`;
}

function epochTitle(base: string, epoch: number): string {
  return epoch <= 0 ? base : `${base} (cleared ${epoch})`;
}

export function chunkMessages(
  messages: SeqMessage[],
  maxCount = CHUNK_MAX_MESSAGES,
  maxBytes = CHUNK_MAX_BYTES,
): SeqMessage[][] {
  const chunks: SeqMessage[][] = [];
  let cur: SeqMessage[] = [];
  let bytes = 0;
  for (const m of messages) {
    const size = Buffer.byteLength(m.content) + 32;
    if (cur.length > 0 && (cur.length >= maxCount || bytes + size > maxBytes)) {
      chunks.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(m);
    bytes += size;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

function hasHostSentTable(inDb: Database.Database): boolean {
  return (
    inDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'host_sent_messages'").get() !== undefined
  );
}

function inboundFrontier(inDb: Database.Database): number {
  const sql = hasHostSentTable(inDb)
    ? `SELECT MAX((SELECT COALESCE(MAX(seq), 0) FROM messages_in),
                  (SELECT COALESCE(MAX(seq), 0) FROM host_sent_messages)) AS seq`
    : 'SELECT COALESCE(MAX(seq), 0) AS seq FROM messages_in';
  return (inDb.prepare(sql).get() as { seq: number }).seq;
}

function readInboundRows(inDb: Database.Database, afterSeq: number | null): TranscriptRow[] {
  const where = afterSeq === null ? '' : 'WHERE seq > @afterSeq';
  const sql = hasHostSentTable(inDb)
    ? `SELECT seq, timestamp, content, 0 AS host_sent FROM messages_in ${where}
       UNION ALL
       SELECT seq, timestamp, content, 1 AS host_sent FROM host_sent_messages ${where}
       ORDER BY seq ASC`
    : `SELECT seq, timestamp, content, 0 AS host_sent FROM messages_in ${where} ORDER BY seq ASC`;
  const rows = inDb.prepare(sql).all(afterSeq === null ? {} : { afterSeq }) as Array<{
    seq: number;
    timestamp: string;
    content: string;
    host_sent: number;
  }>;
  return rows.map((row) => ({
    seq: row.seq,
    timestamp: row.timestamp,
    content: row.content,
    hostSent: row.host_sent === 1,
  }));
}

interface Cursor {
  last_seq: number;
  position: CursorPosition | null;
  thread_created: number;
  epoch: number;
}

function readCursor(sessionId: string): Cursor {
  const row = getDb()
    .prepare(
      'SELECT last_seq, last_in_seq, last_out_seq, thread_created, epoch FROM nmem_export_cursor WHERE session_id = ?',
    )
    .get(sessionId) as
    | {
        last_seq: number;
        last_in_seq: number | null;
        last_out_seq: number | null;
        thread_created: number;
        epoch: number;
      }
    | undefined;
  if (!row) return { last_seq: 0, position: { inSeq: 0, outSeq: 0 }, thread_created: 0, epoch: 0 };
  return {
    last_seq: row.last_seq,
    position:
      row.last_in_seq === null || row.last_out_seq === null
        ? null
        : { inSeq: row.last_in_seq, outSeq: row.last_out_seq },
    thread_created: row.thread_created,
    epoch: row.epoch,
  };
}

function writeCursor(sessionId: string, position: CursorPosition, threadCreated: number, epoch: number): void {
  getDb()
    .prepare(
      `INSERT INTO nmem_export_cursor
         (session_id, last_seq, last_in_seq, last_out_seq, thread_created, epoch, last_pushed_at, updated_at)
       VALUES (@session_id, @last_seq, @last_in_seq, @last_out_seq, @thread_created, @epoch, @ts, @ts)
       ON CONFLICT(session_id) DO UPDATE SET
         last_seq = excluded.last_seq,
         last_in_seq = excluded.last_in_seq,
         last_out_seq = excluded.last_out_seq,
         thread_created = excluded.thread_created,
         epoch = excluded.epoch,
         last_pushed_at = excluded.last_pushed_at,
         updated_at = excluded.updated_at`,
    )
    .run({
      session_id: sessionId,
      last_seq: Math.max(position.inSeq, position.outSeq),
      last_in_seq: position.inSeq,
      last_out_seq: position.outSeq,
      thread_created: threadCreated,
      epoch,
      ts: new Date().toISOString(),
    });
}

function initializeDualCursor(sessionId: string, position: CursorPosition): void {
  getDb()
    .prepare(
      `UPDATE nmem_export_cursor
          SET last_seq = ?, last_in_seq = ?, last_out_seq = ?, updated_at = ?
        WHERE session_id = ?`,
    )
    .run(
      Math.max(position.inSeq, position.outSeq),
      position.inSeq,
      position.outSeq,
      new Date().toISOString(),
      sessionId,
    );
}

function rewindCursorForMissingThread(sessionId: string, position: CursorPosition, epoch: number): void {
  getDb()
    .prepare(
      `UPDATE nmem_export_cursor
          SET last_seq = ?, last_in_seq = ?, last_out_seq = ?, thread_created = 0, epoch = ?, updated_at = ?
        WHERE session_id = ?`,
    )
    .run(
      Math.max(position.inSeq, position.outSeq),
      position.inSeq,
      position.outSeq,
      epoch,
      new Date().toISOString(),
      sessionId,
    );
}

function toWire(chunk: SeqMessage[]): string {
  return JSON.stringify(chunk.map((m) => ({ role: m.role, content: m.content })));
}

async function importThread(
  threadId: string,
  title: string,
  chunk: SeqMessage[],
  spaceOverride: string | null,
): Promise<void> {
  const args = ['t', 'import', '--id', threadId, '-t', title, '-s', SOURCE_TAG, '-m', toWire(chunk)];
  const space = nmemSpace(spaceOverride);
  if (space) args.push('--space', space);
  await execFileAsync(nmemBin(), args, cliOptions());
}

function cliOptions() {
  return {
    env: { ...nmemSettings.get().processEnv(), ...nmemCliEnv() },
    timeout: PUSH_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
  };
}

async function appendThread(threadId: string, chunk: SeqMessage[], position: CursorPosition): Promise<void> {
  const key = `${threadId}:in${position.inSeq}:out${position.outSeq}`;
  const args = ['t', 'append', threadId, '-m', toWire(chunk), '--idempotency-key', key];
  await execFileAsync(nmemBin(), args, cliOptions());
}

interface ExecFileFailure {
  code?: string | number;
  signal?: string;
  stderr?: string | Buffer;
}

export interface NmemPushFailure {
  kind: 'missing-thread' | 'missing-cli' | 'other';
  evidence: {
    error: string;
    exitCode?: string | number;
    signal?: string;
  };
}

/**
 * Classify an nMem CLI failure without retaining the rejected command line.
 * Node's execFile Error.message/stack interpolate every argv value, including
 * the complete `-m <messages>` transcript. Only stderr is safe diagnostic
 * evidence here; it contains the API status and reason without the payload.
 */
export function classifyNmemPushFailure(err: unknown): NmemPushFailure {
  const failure = typeof err === 'object' && err !== null ? (err as ExecFileFailure) : {};
  const rawStderr = Buffer.isBuffer(failure.stderr) ? failure.stderr.toString('utf8') : failure.stderr;
  const stderr = typeof rawStderr === 'string' ? rawStderr.replace(/\s+/g, ' ').trim().slice(0, 1_000) : '';
  const missingCli = failure.code === 'ENOENT';
  const evidence: NmemPushFailure['evidence'] = {
    error: missingCli
      ? `nmem CLI not found at ${nmemBin()} — install it or set NMEM_BIN`
      : stderr
        ? redactValue(stderr)
        : 'nmem CLI failed without stderr',
  };
  if (failure.code !== undefined) evidence.exitCode = failure.code;
  if (failure.signal) evidence.signal = failure.signal;
  if (missingCli) return { kind: 'missing-cli', evidence };
  return {
    kind: /\bThread not found(?::|\b)/i.test(stderr) ? 'missing-thread' : 'other',
    evidence,
  };
}

const inFlight = new Set<string>();
const missingThreadRepairPending = new Set<string>();

const EXPORT_COALESCE_MAX_DEFER_MS = 10 * 60_000;
const EXPORT_COALESCE_MAX_PENDING_MESSAGES = 60;

type Frontier = { inSeq: number; outSeq: number };

const deferredFrontier = new Map<string, { frontier: Frontier; since: number }>();

export function shouldDeferExport(
  sessionId: string,
  cursorPosition: Frontier,
  frontier: Frontier,
  now: number,
  state = deferredFrontier,
): boolean {
  const pending = frontier.inSeq - cursorPosition.inSeq + (frontier.outSeq - cursorPosition.outSeq);
  if (pending <= 0) {
    state.delete(sessionId);
    return false;
  }
  const prior = state.get(sessionId);
  const since = prior?.since ?? now;
  const stalled =
    prior !== undefined && prior.frontier.inSeq === frontier.inSeq && prior.frontier.outSeq === frontier.outSeq;
  if (stalled || pending >= EXPORT_COALESCE_MAX_PENDING_MESSAGES || now - since >= EXPORT_COALESCE_MAX_DEFER_MS) {
    state.delete(sessionId);
    return false;
  }
  state.set(sessionId, { frontier, since });
  return true;
}

export function _resetExportCoalescingForTest(): void {
  deferredFrontier.clear();
}

export function exportSessionToNmem(
  session: Session,
  inDb: Database.Database,
  outDb: Database.Database,
): Promise<void> | undefined {
  if (!isNmemExportEnabled()) return;
  if (!session.messaging_group_id) return;
  if (inFlight.has(session.id)) return;
  if (cachedNmemAvailability() === false) return;

  let policy;
  try {
    policy = resolveNmemPolicy(session);
  } catch (err) {
    log.warn('nmem-export: policy resolution failed', { sessionId: session.id, err });
    return;
  }
  if (!policy.exportEnabled) return;

  let cursor: Cursor;
  try {
    cursor = readCursor(session.id);
  } catch (err) {
    log.warn('nmem-export: cursor read failed', { sessionId: session.id, err });
    return;
  }

  if (cursor.position === null) {
    try {
      const inSeq = inboundFrontier(inDb);
      const outSeq = (outDb.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM messages_out').get() as { seq: number })
        .seq;
      initializeDualCursor(session.id, { inSeq, outSeq });
      log.warn('nmem-export: legacy cursor upgraded at current source frontiers', {
        sessionId: session.id,
        previousLastSeq: cursor.last_seq,
        lastInSeq: inSeq,
        lastOutSeq: outSeq,
        historicalReindexRequired: true,
      });
    } catch (err) {
      log.warn('nmem-export: legacy cursor upgrade failed', { sessionId: session.id, err });
    }
    return;
  }
  const cursorPosition = cursor.position;

  const repairingMissingThread = missingThreadRepairPending.has(session.id);

  if (!repairingMissingThread) {
    try {
      const frontier = {
        inSeq: inboundFrontier(inDb),
        outSeq: (outDb.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM messages_out').get() as { seq: number }).seq,
      };
      if (shouldDeferExport(session.id, cursorPosition, frontier, Date.now())) return;
    } catch (err) {
      log.warn('nmem-export: frontier read failed', { sessionId: session.id, err });
      return;
    }
  }

  let batch: MessageBatch & { rewindPosition?: CursorPosition; rewindSeq?: number };
  try {
    if (repairingMissingThread) {
      const inRows = readInboundRows(inDb, null);
      const outRows = outDb
        .prepare('SELECT seq, timestamp, content FROM messages_out ORDER BY seq ASC')
        .all() as Array<{
        seq: number;
        timestamp: string;
        content: string;
      }>;
      batch = buildMissingThreadRepairBatch(inRows, outRows, cursor.epoch);
    } else {
      const inRows = readInboundRows(inDb, cursorPosition.inSeq);
      const outRows = outDb
        .prepare('SELECT seq, timestamp, content FROM messages_out WHERE seq > ? ORDER BY seq ASC')
        .all(cursorPosition.outSeq) as Array<{ seq: number; timestamp: string; content: string }>;
      batch = buildMessages(inRows, outRows, cursorPosition);
    }
  } catch (err) {
    log.warn('nmem-export: session read failed', { sessionId: session.id, err });
    return;
  }

  const { messages, position, resetBoundaries, maxOrder } = batch;
  const resetOrders = resetBoundaries.map((boundary) => boundary.order);
  if (!repairingMissingThread && position.inSeq <= cursorPosition.inSeq && position.outSeq <= cursorPosition.outSeq) {
    return;
  }

  const title = sessionTitle(session);

  inFlight.add(session.id);
  return (async () => {
    let attemptedThreadId: string | null = null;
    let attemptedEpoch = cursor.epoch;
    try {
      if (!(await probeNmem())) return;

      if (repairingMissingThread) {
        if (batch.rewindPosition === undefined) {
          throw new Error('nmem export repair batch is missing rewindPosition');
        }
        rewindCursorForMissingThread(session.id, batch.rewindPosition, cursor.epoch);
        missingThreadRepairPending.delete(session.id);
        log.info('nmem-export: rebuilding missing remote thread', {
          sessionId: session.id,
          epoch: cursor.epoch,
          rewindInSeq: batch.rewindPosition.inSeq,
          rewindOutSeq: batch.rewindPosition.outSeq,
        });
      }

      if (messages.length === 0) {
        const epoch = cursor.epoch + resetBoundaries.length;
        const threadCreated = epoch === cursor.epoch && !repairingMissingThread ? cursor.thread_created : 0;
        writeCursor(session.id, position, threadCreated, epoch);
        return;
      }

      const segments = segmentByEpoch(messages, resetOrders, cursor.epoch);
      const lastSegment = segments[segments.length - 1];
      let threadCreated = !repairingMissingThread && cursor.thread_created === 1;
      let curEpoch = cursor.epoch;
      for (const seg of segments) {
        if (seg.epoch !== curEpoch) {
          threadCreated = false;
          curEpoch = seg.epoch;
        }
        const threadId = threadIdForEpoch(session.id, seg.epoch);
        attemptedThreadId = threadId;
        attemptedEpoch = seg.epoch;
        const chunks = chunkMessages(seg.messages);
        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i];
          const chunkLast = chunk[chunk.length - 1];
          if (!threadCreated) {
            await importThread(threadId, epochTitle(title, seg.epoch), chunk, policy.space);
            threadCreated = true;
          } else {
            await appendThread(threadId, chunk, chunkLast.positionAfter);
          }
          const isFinalChunk = seg === lastSegment && i === chunks.length - 1;
          const advancePosition = isFinalChunk ? position : chunkLast.positionAfter;
          const advanceOrder = isFinalChunk ? maxOrder : chunkLast.order;
          const epochAtOrder = cursor.epoch + resetsAtOrBelow(resetOrders, advanceOrder);
          const advanceCreated = epochAtOrder === seg.epoch && threadCreated ? 1 : 0;
          writeCursor(session.id, advancePosition, advanceCreated, epochAtOrder);
        }
      }
      log.info('nmem-export: pushed', {
        sessionId: session.id,
        messages: messages.length,
        upToInSeq: position.inSeq,
        upToOutSeq: position.outSeq,
        epoch: cursor.epoch + resetBoundaries.length,
      });
    } catch (err) {
      const failure = classifyNmemPushFailure(err);
      if (failure.kind === 'missing-thread') {
        missingThreadRepairPending.add(session.id);
        log.warn('nmem-export: remote thread missing; repair scheduled', {
          sessionId: session.id,
          threadId: attemptedThreadId,
          epoch: attemptedEpoch,
          ...failure.evidence,
        });
      } else if (failure.kind === 'missing-cli') {
        log.warn('nmem-export: nmem CLI is missing; export is paused until it is installed', {
          sessionId: session.id,
          threadId: attemptedThreadId,
          epoch: attemptedEpoch,
          ...failure.evidence,
        });
      } else {
        log.warn('nmem-export: push failed (will retry)', {
          sessionId: session.id,
          threadId: attemptedThreadId,
          epoch: attemptedEpoch,
          ...failure.evidence,
        });
      }
    } finally {
      inFlight.delete(session.id);
    }
  })();
}

function sessionTitle(session: Session): string {
  try {
    const mg = session.messaging_group_id ? getMessagingGroup(session.messaging_group_id) : undefined;
    if (mg?.name) return mg.name;
    if (mg) return `${mg.channel_type}:${mg.platform_id}`;
  } catch {}
  return `NanoClaw ${session.id}`;
}
