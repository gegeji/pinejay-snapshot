import Database from 'better-sqlite3';

import type { ReadResult } from '../types/read-result.js';
import {
  HOST_SENT_MESSAGES_SCHEMA,
  INBOUND_SCHEMA,
  LEARNING_TURN_AUTHORITY_SCHEMA,
  OUTBOUND_SCHEMA,
} from './schema.js';
import { isUpstreamCrashClassification, type UpstreamCrash } from '../contracts/shared/runtime-event-kinds.js';

const LEARNING_AUTHORITY_WINDOW = 100;

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const escapedTable = table.replace(/'/g, "''");
  return (db.prepare(`PRAGMA table_info('${escapedTable}')`).all() as Array<{ name: string }>).some(
    (c) => c.name === column,
  );
}

function ensureProcessingAckIncarnationColumn(db: Database.Database): void {
  if (hasColumn(db, 'processing_ack', 'incarnation_id')) return;
  db.prepare('ALTER TABLE processing_ack ADD COLUMN incarnation_id TEXT').run();
}

function ensureProcessingAckCrashColumns(db: Database.Database): void {
  if (!hasColumn(db, 'processing_ack', 'crash_classification'))
    db.prepare('ALTER TABLE processing_ack ADD COLUMN crash_classification TEXT').run();
  if (!hasColumn(db, 'processing_ack', 'crash_message'))
    db.prepare('ALTER TABLE processing_ack ADD COLUMN crash_message TEXT').run();
}

export function ensureSchema(dbPath: string, schema: 'inbound' | 'outbound'): void {
  const db = new Database(dbPath);
  db.pragma('journal_mode = DELETE');
  db.exec(schema === 'inbound' ? INBOUND_SCHEMA : OUTBOUND_SCHEMA);
  if (schema === 'outbound') {
    ensureProcessingAckIncarnationColumn(db);
    ensureProcessingAckCrashColumns(db);
  }
  db.close();
}

export function openInboundDbRaw(dbPath: string): Database.Database {
  const db = new Database(dbPath);
  db.pragma('journal_mode = DELETE');
  db.pragma('busy_timeout = 5000');
  return db;
}

export function openOutboundDb(dbPath: string): Database.Database {
  const db = new Database(dbPath, { readonly: true });
  db.pragma('busy_timeout = 5000');
  return db;
}

export function openOutboundDbRw(dbPath: string): Database.Database {
  const db = new Database(dbPath);
  db.pragma('journal_mode = DELETE');
  db.pragma('busy_timeout = 5000');
  return db;
}

export function upsertSessionRouting(
  db: Database.Database,
  routing: { channel_type: string | null; platform_id: string | null; thread_id: string | null },
): void {
  db.prepare(
    `INSERT INTO session_routing (id, channel_type, platform_id, thread_id)
     VALUES (1, @channel_type, @platform_id, @thread_id)
     ON CONFLICT(id) DO UPDATE SET
       channel_type = excluded.channel_type,
       platform_id  = excluded.platform_id,
       thread_id    = excluded.thread_id`,
  ).run(routing);
}

export interface DestinationRow {
  name: string;
  display_name: string | null;
  type: 'channel' | 'agent';
  channel_type: string | null;
  platform_id: string | null;
  agent_group_id: string | null;
}

export function replaceDestinations(db: Database.Database, entries: DestinationRow[]): void {
  const tx = db.transaction((rows: DestinationRow[]) => {
    db.prepare('DELETE FROM destinations').run();
    const stmt = db.prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES (@name, @display_name, @type, @channel_type, @platform_id, @agent_group_id)`,
    );
    for (const row of rows) stmt.run(row);
  });
  tx(entries);
}

export function nextEvenSeq(db: Database.Database): number {
  const inboundMax = (db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM messages_in').get() as { m: number }).m;
  const hostSentMax = hasHostSentTable(db)
    ? (db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM host_sent_messages').get() as { m: number }).m
    : 0;
  const maxSeq = Math.max(inboundMax, hostSentMax);
  return maxSeq < 2 ? 2 : maxSeq + 2 - (maxSeq % 2);
}

function hasHostSentTable(db: Database.Database): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'host_sent_messages'").get() !== undefined
  );
}

export function recordHostSentMessage(
  db: Database.Database,
  message: {
    id: string;
    kind: string;
    timestamp: string;
    channelType: string | null;
    platformId: string | null;
    threadId: string | null;
    content: string;
  },
): boolean {
  let created = false;
  db.transaction(() => {
    db.exec(HOST_SENT_MESSAGES_SCHEMA);
    created =
      db
        .prepare(
          `INSERT OR IGNORE INTO host_sent_messages (id, seq, kind, timestamp, channel_type, platform_id, thread_id, content)
           VALUES (@id, @seq, @kind, @timestamp, @channelType, @platformId, @threadId, @content)`,
        )
        .run({ ...message, seq: nextEvenSeq(db) }).changes === 1;
  })();
  return created;
}

export function insertMessage(
  db: Database.Database,
  message: {
    id: string;
    kind: string;
    timestamp: string;
    platformId: string | null;
    channelType: string | null;
    threadId: string | null;
    content: string;
    processAfter: string | null;
    recurrence: string | null;
    /**
     * 1 = wake the agent (default); 0 = accumulate as context only.
     * Host countDueMessages gates on this; container reads everything.
     */
    trigger?: 0 | 1;
    sourceSessionId?: string | null;
    /**
     * 1 = only deliver on the container's first poll (fresh start).
     * Dying containers (past first poll) skip these rows, so the wake
     * message is consumed only by the freshly-spawned container —
     * race-free respawn invariant.
     */
    onWake?: 0 | 1;
    authenticatedActorUserId?: string | null;
    hostNotice?: boolean;
  },
): boolean {
  let created = false;
  db.transaction(() => {
    const seq = nextEvenSeq(db);
    const insertResult = db
      .prepare(
        `INSERT OR IGNORE INTO messages_in (id, seq, kind, timestamp, status, platform_id, channel_type, thread_id, content, process_after, recurrence, series_id, trigger, source_session_id, on_wake)
         VALUES (@id, @seq, @kind, @timestamp, 'pending', @platformId, @channelType, @threadId, @content, @processAfter, @recurrence, @id, @trigger, @sourceSessionId, @onWake)`,
      )
      .run({
        ...message,
        trigger: message.trigger ?? 1,
        sourceSessionId: message.sourceSessionId ?? null,
        onWake: message.onWake ?? 0,
        seq,
      });

    created = insertResult.changes === 1;
    const isNewTrigger = created && (message.trigger ?? 1) === 1;
    if (!isNewTrigger) return;

    db.exec(LEARNING_TURN_AUTHORITY_SCHEMA);
    const actorUserId = (message.authenticatedActorUserId?.trim() ?? '') || null;
    if (!actorUserId && message.hostNotice === true) return;
    if (!actorUserId) {
      db.prepare('DELETE FROM learning_turn_authority').run();
      return;
    }
    db.prepare('DELETE FROM learning_turn_authority WHERE actor_user_id <> ?').run(actorUserId);
    db.prepare(
      `INSERT INTO learning_turn_authority
           (inbound_message_id, inbound_seq, actor_user_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(inbound_message_id) DO NOTHING`,
    ).run(message.id, seq, actorUserId, message.timestamp);
    db.prepare(
      `DELETE FROM learning_turn_authority
         WHERE inbound_message_id NOT IN (
           SELECT inbound_message_id FROM learning_turn_authority
           ORDER BY inbound_seq DESC LIMIT ?
         )`,
    ).run(LEARNING_AUTHORITY_WINDOW);
  })();
  return created;
}

export function countDueMessages(db: Database.Database): number {
  return (
    db
      .prepare(
        `SELECT COUNT(*) as count FROM messages_in
       WHERE status = 'pending'
         AND trigger = 1
         AND (process_after IS NULL OR datetime(process_after) <= datetime('now'))`,
      )
      .get() as { count: number }
  ).count;
}

export function markMessageFailed(db: Database.Database, messageId: string): void {
  db.prepare("UPDATE messages_in SET status = 'failed' WHERE id = ?").run(messageId);
}

export function markMessagePaused(db: Database.Database, messageId: string): void {
  db.prepare("UPDATE messages_in SET status = 'paused' WHERE id = ?").run(messageId);
}

export type ReplayPolicy = 'replay' | 'park';

/**
 * Per-message crash-replay policy, declared as a top-level `replayPolicy` key
 * in the messages_in content JSON. 'park' = fail-closed: after a crashed or
 * stuck turn the sweep pauses the row instead of blind-retrying, because
 * re-running its side effects (mail sent, external writes) costs more than
 * waiting for a human. Absent, unreadable, or any other value = 'replay'
 * (the historical behavior); a corrupt content blob must never be able to
 * strand a chat message.
 */
export function getMessageReplayPolicy(db: Database.Database, messageId: string): ReplayPolicy {
  const row = db.prepare('SELECT content FROM messages_in WHERE id = ?').get(messageId) as
    { content: string } | undefined;
  if (!row) return 'replay';
  try {
    const parsed = JSON.parse(row.content) as { replayPolicy?: unknown };
    return parsed.replayPolicy === 'park' ? 'park' : 'replay';
  } catch {
    return 'replay';
  }
}

export function retryWithBackoff(db: Database.Database, messageId: string, backoffSec: number): void {
  db.prepare(
    `UPDATE messages_in SET tries = tries + 1, process_after = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+${backoffSec} seconds') WHERE id = ?`,
  ).run(messageId);
}

export function getMessageForRetry(
  db: Database.Database,
  messageId: string,
  status: string,
): { id: string; tries: number; processAfter: string | null } | undefined {
  return db
    .prepare('SELECT id, tries, process_after as processAfter FROM messages_in WHERE id = ? AND status = ?')
    .get(messageId, status) as { id: string; tries: number; processAfter: string | null } | undefined;
}

export function syncProcessingAcks(inDb: Database.Database, outDb: Database.Database): void {
  const completed = outDb.prepare("SELECT message_id FROM processing_ack WHERE status = 'completed'").all() as Array<{
    message_id: string;
  }>;

  if (completed.length === 0) return;

  const updateStmt = inDb.prepare("UPDATE messages_in SET status = 'completed' WHERE id = ? AND status != 'completed'");
  inDb.transaction(() => {
    for (const { message_id } of completed) {
      updateStmt.run(message_id);
    }
  })();
}

export interface CrashedAck {
  messageId: string;
  status: 'crashed' | 'failed';
  upstream: UpstreamCrash | null;
}

export function getCrashedAckIds(outDb: Database.Database): CrashedAck[] {
  const stamped =
    hasColumn(outDb, 'processing_ack', 'crash_classification') && hasColumn(outDb, 'processing_ack', 'crash_message');
  const select = stamped
    ? "SELECT message_id, status, crash_classification, crash_message FROM processing_ack WHERE status IN ('crashed', 'failed')"
    : "SELECT message_id, status, NULL AS crash_classification, NULL AS crash_message FROM processing_ack WHERE status IN ('crashed', 'failed')";
  return (
    outDb.prepare(select).all() as Array<{
      message_id: string;
      status: 'crashed' | 'failed';
      crash_classification: string | null;
      crash_message: string | null;
    }>
  ).map((r) => ({
    messageId: r.message_id,
    status: r.status,
    upstream: isUpstreamCrashClassification(r.crash_classification)
      ? { classification: r.crash_classification, message: r.crash_message ?? '' }
      : null,
  }));
}

export interface ProcessingClaim {
  message_id: string;
  status_changed: string;
  incarnation_id: string | null;
}

export interface PendingChatSnapshot {
  id: string;
  timestamp: string;
  channelType: string | null;
}
export interface BlockedChatByTaskSnapshot {
  taskId: string;
  taskKind: string;
  taskContent: string;
  taskStartedAt: string;
  seriesId: string | null;
  queuedInboundCount: number;
  oldestInboundId: string;
  oldestInboundAt: string;
  waitingMessages: PendingChatSnapshot[];
}

export function getDuePendingChats(inDb: Database.Database, nowMs: number): PendingChatSnapshot[] {
  return inDb
    .prepare(
      `SELECT id, timestamp, channel_type AS channelType FROM messages_in
    WHERE status='pending' AND trigger=1 AND kind IN ('chat','chat-sdk')
      AND (process_after IS NULL OR process_after <= ?)
    ORDER BY timestamp ASC, seq ASC`,
    )
    .all(new Date(nowMs).toISOString()) as PendingChatSnapshot[];
}

export function getBlockedChatByTaskSnapshot(
  inDb: Database.Database,
  outDb: Database.Database,
  nowMs = Date.now(),
): BlockedChatByTaskSnapshot | null {
  const claims = getProcessingClaims(outDb);
  const claimedIds = new Set(claims.map((row) => row.message_id));
  let task: { id: string; kind: string; content: string; series_id: string | null } | undefined;
  let startedAt = '';
  const readTask = inDb.prepare(
    "SELECT id, kind, content, series_id FROM messages_in WHERE id = ? AND kind='task' AND status='pending'",
  );
  for (const claim of claims) {
    task = readTask.get(claim.message_id) as typeof task;
    if (task) {
      startedAt = claim.status_changed;
      break;
    }
  }
  if (!task) return null;
  const queued = getDuePendingChats(inDb, nowMs).filter((row) => !claimedIds.has(row.id));
  if (!queued.length) return null;
  return {
    taskId: task.id,
    taskKind: task.kind,
    taskContent: task.content,
    taskStartedAt: startedAt,
    seriesId: task.series_id,
    queuedInboundCount: queued.length,
    oldestInboundId: queued[0]!.id,
    oldestInboundAt: queued[0]!.timestamp,
    waitingMessages: queued,
  };
}

export function getProcessingClaims(outDb: Database.Database): ProcessingClaim[] {
  const incarnationProjection = hasColumn(outDb, 'processing_ack', 'incarnation_id')
    ? 'incarnation_id'
    : 'NULL AS incarnation_id';
  return outDb
    .prepare(
      `SELECT message_id, status_changed, ${incarnationProjection} FROM processing_ack WHERE status = 'processing'`,
    )
    .all() as ProcessingClaim[];
}

export function deleteOrphanProcessingClaims(outDb: Database.Database): number {
  return outDb.prepare("DELETE FROM processing_ack WHERE status = 'processing'").run().changes;
}

export function deleteCrashedAcks(outDb: Database.Database, messageIds: string[]): number {
  if (messageIds.length === 0) return 0;
  const stmt = outDb.prepare("DELETE FROM processing_ack WHERE message_id = ? AND status IN ('crashed', 'failed')");
  let changes = 0;
  outDb.transaction(() => {
    for (const id of messageIds) changes += stmt.run(id).changes;
  })();
  return changes;
}

export interface ContainerState {
  current_tool: string | null;
  tool_declared_timeout_ms: number | null;
  tool_started_at: string | null;
}

export function getContainerState(outDb: Database.Database): ReadResult<ContainerState> {
  try {
    const row = outDb
      .prepare(
        `SELECT current_tool, tool_declared_timeout_ms, tool_started_at
           FROM container_state WHERE id = 1`,
      )
      .get() as ContainerState | undefined;
    return { value: row ?? null, err: null };
  } catch (err) {
    if (err instanceof Error && /no such table/i.test(err.message)) {
      return { value: null, err: null };
    }
    return { value: null, err: err instanceof Error ? err : new Error(String(err)) };
  }
}

export function hasUnsettledInbound(inDb: Database.Database): boolean {
  if (countDueMessages(inDb) > 0) return true;

  const processing = inDb.prepare(`SELECT count(*) as n FROM messages_in WHERE status = 'processing'`).get() as {
    n: number;
  };
  return processing.n > 0;
}

export function currentChatMaxSeq(inDb: Database.Database, outDb: Database.Database | null): number {
  const inMax = (
    inDb.prepare(`SELECT COALESCE(MAX(seq), 0) as m FROM messages_in WHERE kind IN ('chat','chat-sdk')`).get() as {
      m: number;
    }
  ).m;
  const outMax = outDb
    ? (
        outDb
          .prepare(`SELECT COALESCE(MAX(seq), 0) as m FROM messages_out WHERE kind IN ('chat','chat-sdk')`)
          .get() as { m: number }
      ).m
    : 0;
  return Math.max(inMax, outMax);
}

export interface OutboundMessage {
  id: string;
  kind: string;
  platform_id: string | null;
  channel_type: string | null;
  thread_id: string | null;
  content: string;
  in_reply_to: string | null;
}

export function getDueOutboundMessages(db: Database.Database): OutboundMessage[] {
  return db
    .prepare(
      `SELECT * FROM messages_out
       WHERE (deliver_after IS NULL OR deliver_after <= datetime('now'))
       ORDER BY timestamp ASC, seq ASC`,
    )
    .all() as OutboundMessage[];
}

export type DeliveryStatus = 'delivered' | 'retrying' | 'cancelled' | 'blocked' | 'failed';

export interface DeliveryState {
  message_out_id: string;
  platform_message_id: string | null;
  channel_type: string | null;
  platform_id: string | null;
  thread_id: string | null;
  status: DeliveryStatus;
  delivered_at: string;
  attempts: number;
  next_attempt_at: string | null;
  last_attempt_at: string | null;
  last_error: string | null;
}

export interface RetryDeliveryInput {
  messageOutId: string;
  attempts: number;
  nextAttemptAt: string;
  lastError: string;
}

export interface DeliveryRouteInput {
  channelType: string | null;
  platformId: string | null;
  threadId: string | null;
}

export type DeliveryPartProgress = Map<string, Map<string, string | null>>;

export function getDeliveryPartProgress(db: Database.Database): DeliveryPartProgress {
  migrateDeliveredTable(db);
  const rows = db
    .prepare(
      `SELECT message_out_id, part_key, platform_message_id
       FROM delivery_parts
       ORDER BY message_out_id, part_key`,
    )
    .all() as Array<{ message_out_id: string; part_key: string; platform_message_id: string | null }>;
  const progress: DeliveryPartProgress = new Map();
  for (const row of rows) {
    const parts = progress.get(row.message_out_id) ?? new Map<string, string | null>();
    parts.set(row.part_key, row.platform_message_id);
    progress.set(row.message_out_id, parts);
  }
  return progress;
}

export function markDeliveryPart(
  db: Database.Database,
  messageOutId: string,
  partKey: string,
  platformMessageId: string | null,
): void {
  migrateDeliveredTable(db);
  db.prepare(
    `INSERT INTO delivery_parts (message_out_id, part_key, platform_message_id, sent_at)
     VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(message_out_id, part_key) DO UPDATE SET
       platform_message_id = excluded.platform_message_id,
       sent_at = excluded.sent_at`,
  ).run(messageOutId, partKey, platformMessageId);
}

export function getDeliveryStates(db: Database.Database): Map<string, DeliveryState> {
  migrateDeliveredTable(db);
  const rows = db.prepare('SELECT * FROM delivered').all() as DeliveryState[];
  return new Map(rows.map((row) => [row.message_out_id, row]));
}

export function getCompletedDeliveryIds(db: Database.Database): Set<string> {
  migrateDeliveredTable(db);
  return new Set(
    (
      db.prepare("SELECT message_out_id FROM delivered WHERE status IN ('delivered', 'cancelled')").all() as Array<{
        message_out_id: string;
      }>
    ).map((r) => r.message_out_id),
  );
}

export function getDeliveredIds(db: Database.Database): Set<string> {
  return getCompletedDeliveryIds(db);
}

export function markDelivered(
  db: Database.Database,
  messageOutId: string,
  platformMessageId: string | null,
  route?: DeliveryRouteInput,
): void {
  migrateDeliveredTable(db);
  db.prepare(
    `INSERT INTO delivered (
       message_out_id, platform_message_id, channel_type, platform_id, thread_id, status, delivered_at,
       attempts, next_attempt_at, last_attempt_at, last_error
     )
     VALUES (?, ?, ?, ?, ?, 'delivered', datetime('now'), 0, NULL, NULL, NULL)
     ON CONFLICT(message_out_id) DO UPDATE SET
       platform_message_id = excluded.platform_message_id,
       channel_type = excluded.channel_type,
       platform_id = excluded.platform_id,
       thread_id = excluded.thread_id,
       status = 'delivered',
       delivered_at = datetime('now'),
       next_attempt_at = NULL,
       last_attempt_at = NULL,
       last_error = NULL`,
  ).run(
    messageOutId,
    platformMessageId ?? null,
    route?.channelType ?? null,
    route?.platformId ?? null,
    route?.threadId ?? null,
  );
}

export function markDeliveryRetrying(db: Database.Database, input: RetryDeliveryInput): void {
  migrateDeliveredTable(db);
  db.prepare(
    `INSERT INTO delivered (
       message_out_id, platform_message_id, status, delivered_at,
       attempts, next_attempt_at, last_attempt_at, last_error
     )
     VALUES (?, NULL, 'retrying', datetime('now'), ?, ?, datetime('now'), ?)
     ON CONFLICT(message_out_id) DO UPDATE SET
       status = 'retrying',
       delivered_at = datetime('now'),
       attempts = excluded.attempts,
       next_attempt_at = excluded.next_attempt_at,
       last_attempt_at = datetime('now'),
       last_error = excluded.last_error`,
  ).run(input.messageOutId, input.attempts, input.nextAttemptAt, input.lastError);
}

export function cancelDelivery(db: Database.Database, messageOutId: string, reason: string): void {
  migrateDeliveredTable(db);
  db.prepare(
    `INSERT INTO delivered (
       message_out_id, platform_message_id, status, delivered_at,
       attempts, next_attempt_at, last_attempt_at, last_error
     )
     VALUES (?, NULL, 'cancelled', datetime('now'), 0, NULL, NULL, ?)
     ON CONFLICT(message_out_id) DO UPDATE SET
       status = 'cancelled',
       delivered_at = datetime('now'),
       next_attempt_at = NULL,
       last_attempt_at = NULL,
       last_error = excluded.last_error`,
  ).run(messageOutId, reason.slice(0, 500));
}

export function retryDeliveryNow(db: Database.Database, messageOutId: string): boolean {
  migrateDeliveredTable(db);
  const result = db
    .prepare(
      `UPDATE delivered
          SET next_attempt_at = NULL,
              status = CASE WHEN status = 'blocked' THEN 'retrying' ELSE status END
        WHERE message_out_id = ?`,
    )
    .run(messageOutId);
  return result.changes > 0;
}

export function markLegacyDeliveryFailed(db: Database.Database, messageOutId: string): void {
  migrateDeliveredTable(db);
  db.prepare(
    `INSERT OR IGNORE INTO delivered (
       message_out_id, platform_message_id, status, delivered_at,
       attempts, next_attempt_at, last_attempt_at, last_error
     )
     VALUES (?, NULL, 'failed', datetime('now'), 0, NULL, NULL, NULL)`,
  ).run(messageOutId);
}

export function markDeliveryFailed(db: Database.Database, messageOutId: string): void {
  markLegacyDeliveryFailed(db, messageOutId);
}

export function migrateDeliveredTable(db: Database.Database): void {
  const cols = new Set(
    (db.prepare("PRAGMA table_info('delivered')").all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!cols.has('platform_message_id')) {
    db.prepare('ALTER TABLE delivered ADD COLUMN platform_message_id TEXT').run();
  }
  if (!cols.has('channel_type')) {
    db.prepare('ALTER TABLE delivered ADD COLUMN channel_type TEXT').run();
  }
  if (!cols.has('platform_id')) {
    db.prepare('ALTER TABLE delivered ADD COLUMN platform_id TEXT').run();
  }
  if (!cols.has('thread_id')) {
    db.prepare('ALTER TABLE delivered ADD COLUMN thread_id TEXT').run();
  }
  if (!cols.has('status')) {
    db.prepare("ALTER TABLE delivered ADD COLUMN status TEXT NOT NULL DEFAULT 'delivered'").run();
  }
  if (!cols.has('attempts')) {
    db.prepare('ALTER TABLE delivered ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0').run();
  }
  if (!cols.has('next_attempt_at')) {
    db.prepare('ALTER TABLE delivered ADD COLUMN next_attempt_at TEXT').run();
  }
  if (!cols.has('last_attempt_at')) {
    db.prepare('ALTER TABLE delivered ADD COLUMN last_attempt_at TEXT').run();
  }
  if (!cols.has('last_error')) {
    db.prepare('ALTER TABLE delivered ADD COLUMN last_error TEXT').run();
  }
  db.prepare('CREATE INDEX IF NOT EXISTS idx_delivered_platform_message_id ON delivered(platform_message_id)').run();
  db.prepare(
    `CREATE TABLE IF NOT EXISTS delivery_parts (
       message_out_id TEXT NOT NULL,
       part_key TEXT NOT NULL,
       platform_message_id TEXT,
       sent_at TEXT NOT NULL,
       PRIMARY KEY (message_out_id, part_key)
     )`,
  ).run();
}

export function migrateMessagesInTable(db: Database.Database): void {
  const cols = new Set(
    (db.prepare("PRAGMA table_info('messages_in')").all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!cols.has('series_id')) {
    db.prepare('ALTER TABLE messages_in ADD COLUMN series_id TEXT').run();
    db.prepare('UPDATE messages_in SET series_id = id WHERE series_id IS NULL').run();
    db.prepare('CREATE INDEX IF NOT EXISTS idx_messages_in_series ON messages_in(series_id)').run();
  }
  if (!cols.has('trigger')) {
    db.prepare('ALTER TABLE messages_in ADD COLUMN trigger INTEGER NOT NULL DEFAULT 1').run();
  }
  if (!cols.has('turn_id')) {
    db.prepare('ALTER TABLE messages_in ADD COLUMN turn_id TEXT').run();
    db.prepare('CREATE INDEX IF NOT EXISTS idx_messages_in_turn_id ON messages_in(turn_id)').run();
  }
  if (!cols.has('system_prompt_addendum')) {
    db.prepare('ALTER TABLE messages_in ADD COLUMN system_prompt_addendum TEXT').run();
  }
  if (!cols.has('source_session_id')) {
    db.prepare('ALTER TABLE messages_in ADD COLUMN source_session_id TEXT').run();
  }
  if (!cols.has('on_wake')) {
    db.prepare('ALTER TABLE messages_in ADD COLUMN on_wake INTEGER NOT NULL DEFAULT 0').run();
  }
  migrateLearningTurnAuthority(db);
}

export const LIVE_TASK_SERIES_INDEX = 'ux_messages_in_live_task_series';

export interface DuplicateKeyReport {
  readonly index: string;
  readonly keys: readonly string[];
  readonly duplicateKeyCount: number;
}

export function migrateRecoveryConstraints(db: Database.Database): DuplicateKeyReport | null {
  const present = db
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get(LIVE_TASK_SERIES_INDEX);
  if (present) return null;
  const duplicates = db
    .prepare(
      `SELECT series_id AS key FROM messages_in
        WHERE kind = 'task' AND status IN ('pending', 'paused') AND series_id IS NOT NULL
        GROUP BY series_id HAVING COUNT(*) > 1`,
    )
    .all() as Array<{ key: string }>;
  if (duplicates.length > 0) {
    return {
      index: LIVE_TASK_SERIES_INDEX,
      keys: duplicates.slice(0, 20).map((row) => row.key),
      duplicateKeyCount: duplicates.length,
    };
  }
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS ${LIVE_TASK_SERIES_INDEX}
       ON messages_in(series_id) WHERE kind = 'task' AND status IN ('pending', 'paused')`,
  );
  return null;
}

export function migrateLearningTurnAuthority(db: Database.Database): void {
  db.exec(LEARNING_TURN_AUTHORITY_SCHEMA);
  const legacy = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'learning_turn_owner'`)
    .get() as { name: string } | undefined;
  if (!legacy) return;
  db.exec(`
    INSERT INTO learning_turn_authority (inbound_message_id, inbound_seq, actor_user_id, updated_at)
      SELECT inbound_message_id, inbound_seq, actor_user_id, updated_at FROM learning_turn_owner
      WHERE true
      ON CONFLICT(inbound_message_id) DO NOTHING;
    DROP TABLE learning_turn_owner;
  `);
}

export function migrateHostSentMessagesTable(db: Database.Database): void {
  db.exec(HOST_SENT_MESSAGES_SCHEMA);
}

export function migrateSuggestedJobsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS suggested_jobs (
      id               TEXT PRIMARY KEY,
      blueprint_id     TEXT,
      prompt           TEXT NOT NULL,
      recurrence       TEXT NOT NULL,
      dedup_key        TEXT NOT NULL UNIQUE,
      status           TEXT NOT NULL DEFAULT 'pending',
      platform_id      TEXT,
      channel_type     TEXT,
      thread_id        TEXT,
      created_at       TEXT NOT NULL,
      resolved_at      TEXT,
      resolved_task_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_suggested_jobs_status ON suggested_jobs(status);
  `);
}

export function getInboundSourceSessionId(db: Database.Database, messageId: string): string | null {
  const row = db.prepare('SELECT source_session_id FROM messages_in WHERE id = ?').get(messageId) as
    { source_session_id: string | null } | undefined;
  return row?.source_session_id ?? null;
}

export function getMostRecentPeerSourceSessionId(db: Database.Database, peerAgentGroupId: string): string | null {
  const row = db
    .prepare(
      `SELECT source_session_id FROM messages_in
        WHERE channel_type = 'agent'
          AND platform_id = ?
          AND source_session_id IS NOT NULL
        ORDER BY seq DESC
        LIMIT 1`,
    )
    .get(peerAgentGroupId) as { source_session_id: string | null } | undefined;
  return row?.source_session_id ?? null;
}
