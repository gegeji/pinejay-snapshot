import { getConfig } from '../config.js';
import { errToString, writeStructuredError } from '../structured-events.js';
import type { UpstreamCrash } from '@shared/runtime-event-kinds.js';
import {
  currentIncarnationId,
  getOutboundDb,
  getTableColumns,
  openInboundDbSnapshot,
  withInboundDbSnapshot,
} from './connection.js';

const MAX_SCAN_PAGES = 20;

function hasOnWakeColumn(db: ReturnType<typeof openInboundDbSnapshot>['db']): boolean {
  return getTableColumns(db, 'messages_in').has('on_wake');
}

export interface MessageInRow {
  id: string;
  seq: number | null;
  kind: string;
  timestamp: string;
  status: string;
  process_after: string | null;
  recurrence: string | null;
  series_id: string | null;
  tries: number;
  /** 1 = wake-eligible (default); 0 = accumulated context only */
  trigger: number;
  platform_id: string | null;
  channel_type: string | null;
  thread_id: string | null;
  content: string;
  /**
   * UUID the Host stamps on the woken trigger row before waking the
   * container. Usage records carry it, and Chronicle groups also close their
   * in_flight trace by it. Null for rows never woken by the Host.
   */
  turn_id: string | null;
  /**
   * Grounding gate: <grounded_facts>{...}</grounded_facts> JSON
   * payload the host injects per chronicle_agent turn. Runner formatter
   * prepends to the chat-message block. Null/empty/`<grounded_facts/>` →
   * formatter skips prepend (empty marker means "gate ran but matched 0").
   */
  system_prompt_addendum: string | null;
  /**
   * 1 = only deliver on the container's first poll (fresh start).
   * Dying containers (past first poll) skip these rows — race-free respawn.
   * May be absent on pre-migration session DBs; see hasOnWakeColumn().
   */
  on_wake?: number;
}

function getMaxMessagesPerPrompt(): number {
  try {
    return getConfig().maxMessagesPerPrompt;
  } catch {
    return 10;
  }
}

function ackedAmong(outbound: ReturnType<typeof getOutboundDb>, ids: string[]): Set<string> {
  if (ids.length === 0) return new Set();
  const placeholders = ids.map(() => '?').join(', ');
  const rows = outbound
    .prepare(`SELECT message_id FROM processing_ack WHERE message_id IN (${placeholders})`)
    .all(...ids) as Array<{ message_id: string }>;
  return new Set(rows.map((r) => r.message_id));
}

export function getPendingMessages(isFirstPoll = false): MessageInRow[] {
  const inboundHandle = openInboundDbSnapshot();
  const inbound = inboundHandle.db;
  const outbound = getOutboundDb();

  try {
    const onWakeFilter = hasOnWakeColumn(inbound) ? 'AND (on_wake = 0 OR ?1 = 1)' : '';
    const stmt = inbound.prepare(
      `SELECT * FROM messages_in
         WHERE status = 'pending'
           AND (process_after IS NULL OR datetime(process_after) <= datetime('now'))
           ${onWakeFilter}
         ORDER BY seq DESC
         LIMIT ?2 OFFSET ?3`,
    );

    const cap = getMaxMessagesPerPrompt();
    const visible: MessageInRow[] = [];
    let offset = 0;
    for (let page = 0; page < MAX_SCAN_PAGES && visible.length < cap; page++) {
      const rows = stmt.all(isFirstPoll ? 1 : 0, cap, offset) as MessageInRow[];
      if (rows.length === 0) break;
      offset += rows.length;
      const ackedIds = ackedAmong(
        outbound,
        rows.map((m) => m.id),
      );
      for (const m of rows) {
        if (ackedIds.has(m.id) || !isPollVisible(m)) continue;
        visible.push(m);
        if (visible.length >= cap) break;
      }
      if (rows.length < cap) break;
    }

    return visible.reverse();
  } finally {
    inboundHandle.close();
  }
}

function isPollVisible(msg: MessageInRow): boolean {
  if (msg.kind !== 'task' || msg.series_id !== 'hermes-weekly-self-understanding') return true;

  try {
    const content = JSON.parse(msg.content) as {
      suppress_result_text?: unknown;
      hermes_prepared_message_id?: unknown;
      hermes_prepared_process_after?: unknown;
      hermes_run_dir?: unknown;
      hermes_bundle_path?: unknown;
    };
    return (
      content.suppress_result_text === true &&
      content.hermes_prepared_message_id === msg.id &&
      content.hermes_prepared_process_after === msg.process_after &&
      typeof content.hermes_run_dir === 'string' &&
      typeof content.hermes_bundle_path === 'string'
    );
  } catch (err) {
    writeStructuredError({
      severity: 'warn',
      summary: `isPollVisible JSON parse failed; defaulting to visible (${msg.id})`,
      detail: {
        kind: 'observability.event-write-failed',
        originalKind: 'message-poll-invisible',
        error: errToString(err),
      },
    });
    return true;
  }
}

const CRASH_MESSAGE_MAX_CHARS = 500;

function setAckStatus(
  ids: string[],
  status: 'processing' | 'completed' | 'failed' | 'crashed',
  upstream: UpstreamCrash | null = null,
): void {
  if (ids.length === 0) return;
  const db = getOutboundDb();
  const incarnationId = currentIncarnationId();
  const stmt = db.prepare(
    'INSERT OR REPLACE INTO processing_ack (message_id, status, status_changed, incarnation_id, crash_classification, crash_message)' +
      " VALUES (?, ?, datetime('now'), ?, ?, ?)",
  );
  const message = upstream ? upstream.message.slice(0, CRASH_MESSAGE_MAX_CHARS) : null;
  db.transaction(() => {
    for (const id of ids) stmt.run(id, status, incarnationId, upstream?.classification ?? null, message);
  })();
}

export function markProcessing(ids: string[]): void {
  setAckStatus(ids, 'processing');
}

export function markCompleted(ids: string[]): void {
  setAckStatus(ids, 'completed');
}

export function markFailed(id: string): void {
  setAckStatus([id], 'failed');
}

export function hasRetryableAck(ids: string[]): boolean {
  if (ids.length === 0) return false;
  const placeholders = ids.map(() => '?').join(', ');
  const row = getOutboundDb()
    .prepare(
      `SELECT 1 FROM processing_ack WHERE status IN ('failed', 'crashed') AND message_id IN (${placeholders}) LIMIT 1`,
    )
    .get(...ids);
  return row !== undefined && row !== null;
}

export function markCrashed(ids: string[], upstream: UpstreamCrash | null = null): void {
  setAckStatus(ids, 'crashed', upstream);
}

export function getMessageIn(id: string): MessageInRow | undefined {
  return withInboundDbSnapshot(
    (db) => db.prepare('SELECT * FROM messages_in WHERE id = ?').get(id) as MessageInRow | undefined,
  );
}

export function isQuestionResponseRow(row: MessageInRow): boolean {
  if (row.kind !== 'system') return false;
  try {
    return (JSON.parse(row.content) as { type?: unknown })?.type === 'question_response';
  } catch {
    return false;
  }
}

export function findQuestionResponse(questionId: string): MessageInRow | undefined {
  const outbound = getOutboundDb();
  const response = withInboundDbSnapshot(
    (db) =>
      db
        .prepare("SELECT * FROM messages_in WHERE status = 'pending' AND content LIKE ?")
        .get(`%"questionId":"${questionId}"%`) as MessageInRow | undefined,
  );

  if (!response) return undefined;

  const acked = outbound.prepare('SELECT 1 FROM processing_ack WHERE message_id = ?').get(response.id);
  if (acked) return undefined;

  return response;
}
