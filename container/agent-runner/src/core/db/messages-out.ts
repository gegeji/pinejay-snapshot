import { createHash } from 'node:crypto';

import { currentIncarnationId, getOutboundDb, reopenOutboundDb, withInboundDbSnapshot } from './connection.js';
import { getCurrentTurn } from './current-turn.js';
import { errToString, writeStructuredError } from '../structured-events.js';

export interface MessageOutRow {
  id: string;
  seq: number | null;
  in_reply_to: string | null;
  timestamp: string;
  deliver_after: string | null;
  recurrence: string | null;
  kind: string;
  platform_id: string | null;
  channel_type: string | null;
  thread_id: string | null;
  content: string;
}

export interface WriteMessageOut {
  id: string;
  in_reply_to?: string | null;
  deliver_after?: string | null;
  recurrence?: string | null;
  kind: string;
  platform_id?: string | null;
  channel_type?: string | null;
  thread_id?: string | null;
  content: string;
}

export function mintIdempotentOutboundId(msg: Omit<WriteMessageOut, 'id'>): string | null {
  const turn = getCurrentTurn();
  const anchor = turn?.taskId ?? turn?.inReplyTo ?? turn?.turnId ?? null;
  if (!anchor) return null;
  const hash = createHash('sha256')
    .update(
      [anchor, msg.kind, msg.channel_type ?? '', msg.platform_id ?? '', msg.thread_id ?? '', msg.content].join('\0'),
    )
    .digest('hex')
    .slice(0, 24);
  return `msg-i${hash}`;
}

export interface IdempotentWriteResult {
  seq: number;
  deduped: boolean;
}

export function writeMessageOutIdempotent(msg: WriteMessageOut): IdempotentWriteResult {
  return withStaleHandleRetry(msg, attemptWriteMessageOutIdempotent, (result) => result.seq);
}

function attemptWriteMessageOutIdempotent(
  msg: WriteMessageOut,
  outbound: ReturnType<typeof getOutboundDb>,
): IdempotentWriteResult {
  const inbound = readInboundSeqHint();
  outbound.exec('BEGIN IMMEDIATE');
  try {
    const existing = outbound.prepare('SELECT seq FROM messages_out WHERE id = ?').get(msg.id) as
      { seq: number } | undefined;
    if (existing) {
      outbound.exec('COMMIT');
      return { seq: existing.seq, deduped: true };
    }
    const { nextSeq, inboundReadError, verified } = insertMessageOutLocked(outbound, msg, inbound);
    outbound.exec('COMMIT');
    if (verified) emitInboundReadVerified(nextSeq, inbound);
    if (inboundReadError !== null) {
      emitOutboundWriteDegraded('inbound-seq-read', inboundReadError, {
        recovered: true,
        attempts: inbound.retries + 1,
        seq: nextSeq,
        messageKind: msg.kind,
      });
    }
    return { seq: nextSeq, deduped: false };
  } catch (err) {
    try {
      outbound.exec('ROLLBACK');
    } catch {}
    throw err;
  }
}

export interface AskQuestionCard {
  sentAt: string;
  title: string;
  question: string;
  options: Array<{ label: string; selectedLabel?: string; value: string }>;
}

export function getAskQuestionCard(questionId: string): AskQuestionCard | undefined {
  const row = getOutboundDb().prepare('SELECT timestamp, content FROM messages_out WHERE id = ?').get(questionId) as
    { timestamp: string; content: string } | undefined;
  if (!row) return undefined;
  try {
    const content = JSON.parse(row.content);
    if (content?.type !== 'ask_question') return undefined;
    return {
      sentAt: row.timestamp,
      title: String(content.title ?? ''),
      question: String(content.question ?? ''),
      options: Array.isArray(content.options) ? content.options : [],
    };
  } catch {
    return undefined;
  }
}

export function writeMessageOut(msg: WriteMessageOut): number {
  return withStaleHandleRetry(msg, attemptWriteMessageOut, (seq) => seq);
}

function withStaleHandleRetry<T>(
  msg: WriteMessageOut,
  attempt: (msg: WriteMessageOut, outbound: ReturnType<typeof getOutboundDb>) => T,
  seqOf: (result: T) => number,
): T {
  try {
    return attempt(msg, getOutboundDb());
  } catch (err) {
    if (!isStaleOutboundHandleError(err)) throw err;
    const reopened = reopenOutboundDb();
    try {
      const result = attempt(msg, reopened);
      emitOutboundWriteDegraded('outbound-reopen', err, {
        recovered: true,
        seq: seqOf(result),
        messageKind: msg.kind,
      });
      return result;
    } catch (retryErr) {
      emitOutboundWriteDegraded('outbound-reopen', retryErr, { recovered: false, messageKind: msg.kind });
      throw retryErr;
    }
  }
}

function isStaleOutboundHandleError(err: unknown): boolean {
  const code = (err as { code?: unknown }).code;
  if (typeof code !== 'string') return false;
  return code.startsWith('SQLITE_READONLY') || code === 'SQLITE_IOERR_VNODE';
}

function emitOutboundWriteDegraded(
  stage: 'inbound-seq-read' | 'outbound-reopen',
  err: unknown,
  outcome: { recovered: boolean; seq?: number; messageKind: string; attempts?: number },
): void {
  const errorCode = typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code : undefined;
  writeStructuredError({
    severity: 'error',
    summary:
      stage === 'inbound-seq-read'
        ? `outbound write degraded: inbound seq read failed (${outcome.recovered ? 'wrote with outbound-only seq' : 'write failed'})`
        : `outbound write degraded: stale outbound handle reopened (${outcome.recovered ? 'retry succeeded' : 'retry failed'})`,
    detail: {
      kind: 'agent.outbound-write-degraded',
      stage,
      rawError: errToString(err),
      errorCode,
      recovered: outcome.recovered,
      seq: outcome.seq,
      messageKind: outcome.messageKind,
      attempts: outcome.attempts ?? (stage === 'outbound-reopen' ? 2 : 1),
    },
  });
}

function attemptWriteMessageOut(msg: WriteMessageOut, outbound: ReturnType<typeof getOutboundDb>): number {
  const inbound = readInboundSeqHint();
  outbound.exec('BEGIN IMMEDIATE');
  try {
    const { nextSeq, inboundReadError, verified } = insertMessageOutLocked(outbound, msg, inbound);
    outbound.exec('COMMIT');
    if (verified) emitInboundReadVerified(nextSeq, inbound);
    if (inboundReadError !== null) {
      emitOutboundWriteDegraded('inbound-seq-read', inboundReadError, {
        recovered: true,
        attempts: inbound.retries + 1,
        seq: nextSeq,
        messageKind: msg.kind,
      });
    }
    return nextSeq;
  } catch (err) {
    try {
      outbound.exec('ROLLBACK');
    } catch {}
    throw err;
  }
}

export interface OutboundArtifactEntry {
  id: string;
  channel: string | null;
  threadId: string | null;
  contentExcerpt: string;
}

export function getOutboundArtifactEntriesSince(sinceSeq: number): OutboundArtifactEntry[] {
  const rows = getOutboundDb()
    .prepare('SELECT id, channel_type, thread_id, content FROM messages_out WHERE seq > ? ORDER BY seq')
    .all(sinceSeq) as Array<{ id: string; channel_type: string | null; thread_id: string | null; content: string }>;
  return rows.map((row) => ({
    id: row.id,
    channel: row.channel_type,
    threadId: row.thread_id,
    contentExcerpt: row.content.slice(0, 120),
  }));
}

interface InboundSeqHint {
  maxSeq: number;
  error: unknown;
  retries: number;
  elapsedMs: number;
}

export function readInboundSeqHint(): InboundSeqHint {
  const start = performance.now();
  let retries = 0;
  try {
    const maxSeq = withInboundDbSnapshot(
      (db) => (db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM messages_in').get() as { m: number }).m,
      () => {
        retries++;
      },
    );
    return { maxSeq, error: null, retries, elapsedMs: Math.round(performance.now() - start) };
  } catch (error) {
    return { maxSeq: 0, error, retries, elapsedMs: Math.round(performance.now() - start) };
  }
}

function emitInboundReadVerified(seq: number, hint: InboundSeqHint): void {
  writeStructuredError({
    severity: 'info',
    summary: '会话收件库只读查询已通过',
    detail: {
      kind: 'agent.inbound-read-verified',
      stage: 'inbound-seq-read',
      seq,
      inboundMaxSeq: hint.maxSeq,
      retries: hint.retries,
      elapsedMs: hint.elapsedMs,
      incarnationId: currentIncarnationId(),
    },
  });
}

function insertMessageOutLocked(
  outbound: ReturnType<typeof getOutboundDb>,
  msg: WriteMessageOut,
  inbound: InboundSeqHint,
): { nextSeq: number; inboundReadError: unknown; verified: boolean } {
  const maxOut = (outbound.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM messages_out').get() as { m: number }).m;
  const maxIn = inbound.maxSeq;
  const inboundReadError = inbound.error;
  const max = Math.max(maxOut, maxIn);
  const nextSeq = max % 2 === 0 ? max + 1 : max + 2;

  // bun:sqlite requires named parameters to be passed with the prefix character
  // in the JS object keys (better-sqlite3 auto-stripped it, bun:sqlite does not).
  outbound
    .prepare(
      `INSERT INTO messages_out (id, seq, in_reply_to, timestamp, deliver_after, recurrence, kind, platform_id, channel_type, thread_id, content)
     VALUES ($id, $seq, $in_reply_to, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), $deliver_after, $recurrence, $kind, $platform_id, $channel_type, $thread_id, $content)`,
    )
    .run({
      $id: msg.id,
      $seq: nextSeq,
      $in_reply_to: msg.in_reply_to ?? null,
      $deliver_after: msg.deliver_after ?? null,
      $recurrence: msg.recurrence ?? null,
      $kind: msg.kind,
      $platform_id: msg.platform_id ?? null,
      $channel_type: msg.channel_type ?? null,
      $thread_id: msg.thread_id ?? null,
      $content: msg.content,
    });
  const healthKey = 'inbound-seq-read-health';
  const health = `${currentIncarnationId()}:${inboundReadError === null ? 'readable' : 'unreadable'}`;
  const previous = outbound.prepare('SELECT value FROM session_state WHERE key=?').get(healthKey) as {
    value: string;
  } | null;
  const changed = previous?.value !== health;
  if (changed)
    outbound
      .prepare('INSERT OR REPLACE INTO session_state (key,value,updated_at) VALUES (?,?,?)')
      .run(healthKey, health, new Date().toISOString());
  return { nextSeq, inboundReadError, verified: changed && inboundReadError === null };
}

export function getMessageIdBySeq(seq: number): string | null {
  const inRow = withInboundDbSnapshot(
    (db) => db.prepare('SELECT id FROM messages_in WHERE seq = ?').get(seq) as { id: string } | undefined,
  );
  if (inRow) return inRow.id;

  const outRow = getOutboundDb().prepare('SELECT id FROM messages_out WHERE seq = ?').get(seq) as
    { id: string } | undefined;
  if (!outRow) return null;

  const deliveredRow = withInboundDbSnapshot(
    (db) =>
      db.prepare('SELECT platform_message_id FROM delivered WHERE message_out_id = ?').get(outRow.id) as
        { platform_message_id: string | null } | undefined,
  );
  if (deliveredRow?.platform_message_id) return deliveredRow.platform_message_id;

  return outRow.id;
}

export function getRoutingBySeq(
  seq: number,
): { channel_type: string | null; platform_id: string | null; thread_id: string | null } | null {
  const inRow = withInboundDbSnapshot(
    (db) =>
      db.prepare('SELECT channel_type, platform_id, thread_id FROM messages_in WHERE seq = ?').get(seq) as
        { channel_type: string | null; platform_id: string | null; thread_id: string | null } | undefined,
  );
  if (inRow) return inRow;

  const outRow = getOutboundDb()
    .prepare('SELECT channel_type, platform_id, thread_id FROM messages_out WHERE seq = ?')
    .get(seq) as { channel_type: string | null; platform_id: string | null; thread_id: string | null } | undefined;
  return outRow ?? null;
}

export function getMaxOutboundSeq(): number {
  const outbound = getOutboundDb();
  return (outbound.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM messages_out').get() as { m: number }).m;
}

const USER_VISIBLE_OUTBOUND_KINDS = ['chat', 'chat-sdk', 'widget_attachment'];

export function hasVisibleOutboundSince(sinceSeq: number): boolean {
  const outbound = getOutboundDb();
  const placeholders = USER_VISIBLE_OUTBOUND_KINDS.map(() => '?').join(', ');
  const row = outbound
    .prepare(
      `SELECT 1 FROM messages_out
       WHERE seq > ?
         AND kind IN (${placeholders})
         AND content NOT LIKE '%"agent_error":true%'
       LIMIT 1`,
    )
    .get(sinceSeq, ...USER_VISIBLE_OUTBOUND_KINDS);
  return row != null;
}

export function getVisibleChatOutboundSince(sinceSeq: number): Array<{ id: string; text: string }> {
  const outbound = getOutboundDb();
  const rows = outbound
    .prepare(
      `SELECT id, content FROM messages_out
       WHERE seq > ?
         AND kind = 'chat'
         AND content NOT LIKE '%"agent_error":true%'`,
    )
    .all(sinceSeq) as Array<{ id: string; content: string }>;
  const out: Array<{ id: string; text: string }> = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.content) as { text?: unknown };
      if (typeof parsed.text === 'string') out.push({ id: row.id, text: parsed.text });
    } catch {}
  }
  return out;
}

export function getChatOutboundForInboundIds(inboundIds: string[]): Array<{ id: string; text: string }> {
  if (inboundIds.length === 0) return [];
  const outbound = getOutboundDb();
  const placeholders = inboundIds.map(() => '?').join(', ');
  const rows = outbound
    .prepare(
      `SELECT id, content FROM messages_out
       WHERE in_reply_to IN (${placeholders})
         AND kind = 'chat'
         AND content NOT LIKE '%"agent_error":true%'
       ORDER BY seq ASC`,
    )
    .all(...inboundIds) as Array<{ id: string; content: string }>;
  const out: Array<{ id: string; text: string }> = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.content) as { text?: unknown };
      if (typeof parsed.text === 'string') out.push({ id: row.id, text: parsed.text });
    } catch {}
  }
  return out;
}

export function getUndeliveredMessages(): MessageOutRow[] {
  return getOutboundDb()
    .prepare(
      `SELECT * FROM messages_out
       WHERE (deliver_after IS NULL OR deliver_after <= datetime('now'))
       ORDER BY timestamp ASC`,
    )
    .all() as MessageOutRow[];
}

export interface DeliveredMessage {
  platformMessageId: string;
  channelType: string | null;
  platformId: string | null;
  threadId: string | null;
  deliveredAt: number;
}

export function getDeliveredMessage(messageOutId: string): DeliveredMessage | null {
  const sent = getOutboundDb()
    .prepare('SELECT channel_type, platform_id, thread_id FROM messages_out WHERE id = ?')
    .get(messageOutId) as
    { channel_type: string | null; platform_id: string | null; thread_id: string | null } | undefined;
  if (!sent) return null;
  const row = withInboundDbSnapshot(
    (db) =>
      db
        .prepare(
          `SELECT platform_message_id, delivered_at FROM delivered WHERE message_out_id = ? AND status = 'delivered'`,
        )
        .get(messageOutId) as { platform_message_id: string | null; delivered_at: string } | undefined,
  );
  if (!row?.platform_message_id) return null;
  const stamp = /T/.test(row.delivered_at) ? row.delivered_at : `${row.delivered_at.replace(' ', 'T')}Z`;
  const deliveredAt = Date.parse(stamp);
  if (!Number.isFinite(deliveredAt)) return null;
  return {
    platformMessageId: row.platform_message_id,
    channelType: sent.channel_type,
    platformId: sent.platform_id,
    threadId: sent.thread_id,
    deliveredAt,
  };
}
