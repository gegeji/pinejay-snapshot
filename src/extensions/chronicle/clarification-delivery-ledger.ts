import { createHash } from 'node:crypto';

import { getWritableDb } from './db/connection.js';
import {
  confirmClarificationDelivery,
  type ClarificationDeliverySkipReason,
  type ConfirmClarificationDeliveryResult,
} from './db/writes-topics.js';
import { nowIso, requireIsoTimestamp, requirePositiveInteger } from './db/helpers.js';

export interface ClarificationDeliveryRoute {
  platformId?: string | null;
  channelType?: string | null;
  threadId?: string | null;
}

export interface QueueClarificationDeliveryInput {
  operationId: string;
  sessionId: string;
  outboundMessageId: string;
  messageText: string;
  route: ClarificationDeliveryRoute;
  requestIds: readonly number[];
  createdAt?: string;
}

export interface ClarificationDeliveryOperation {
  operationId: string;
  sessionId: string;
  outboundMessageId: string;
  messageText: string;
  route: Required<ClarificationDeliveryRoute>;
  requestIds: number[];
  createdAt: string;
}

export interface QueueClarificationDeliveryResult extends ClarificationDeliveryOperation {
  created: boolean;
}

export type EnqueueClarificationOutbound = (operation: ClarificationDeliveryOperation) => void;

function hashQuestion(question: string): string {
  return createHash('sha256').update(question).digest('hex');
}

function requireNonEmpty(name: string, value: string): string {
  if (!value) throw new Error(`${name} required`);
  return value;
}

function normalizedRoute(route: ClarificationDeliveryRoute): Required<ClarificationDeliveryRoute> {
  return {
    platformId: route.platformId ?? null,
    channelType: route.channelType ?? null,
    threadId: route.threadId ?? null,
  };
}

function normalizeInput(input: QueueClarificationDeliveryInput): ClarificationDeliveryOperation {
  const requestIds = [...new Set(input.requestIds.map((id) => requirePositiveInteger('request_id', id)))].sort(
    (a, b) => a - b,
  );
  if (requestIds.length === 0) throw new Error('request_ids required');
  return {
    operationId: requireNonEmpty('operation_id', input.operationId),
    sessionId: requireNonEmpty('session_id', input.sessionId),
    outboundMessageId: requireNonEmpty('outbound_message_id', input.outboundMessageId),
    messageText: requireNonEmpty('message_text', input.messageText),
    route: normalizedRoute(input.route),
    requestIds,
    createdAt: input.createdAt ? requireIsoTimestamp('created_at', input.createdAt) : nowIso(),
  };
}

interface LedgerRow extends Omit<ClarificationDeliveryOperation, 'requestIds'> {
  requestId: number;
  state: string;
  deliveredAt: string | null;
  markedAt: string | null;
  lastError: string | null;
}

function operationFromRows(rows: LedgerRow[]): ClarificationDeliveryOperation {
  const first = rows[0];
  if (!first) throw new Error('clarification delivery operation not found');
  return {
    operationId: first.operationId,
    sessionId: first.sessionId,
    outboundMessageId: first.outboundMessageId,
    messageText: first.messageText,
    route: first.route,
    requestIds: rows.map((row) => row.requestId).sort((a, b) => a - b),
    createdAt: first.createdAt,
  };
}

function loadOperationRows(operationId: string): LedgerRow[] {
  const db = getWritableDb();
  return db
    .prepare(
      `SELECT operation_id, request_id, session_id, outbound_message_id, message_text,
              platform_id, channel_type, thread_id, created_at, state, delivered_at,
              marked_at, last_error
         FROM clarification_delivery_ledger
        WHERE operation_id = ?
        ORDER BY request_id`,
    )
    .all(operationId)
    .map((row) => {
      const r = row as Record<string, string | number | null>;
      return {
        operationId: String(r.operation_id),
        requestId: Number(r.request_id),
        sessionId: String(r.session_id),
        outboundMessageId: String(r.outbound_message_id),
        messageText: String(r.message_text),
        route: {
          platformId: r.platform_id as string | null,
          channelType: r.channel_type as string | null,
          threadId: r.thread_id as string | null,
        },
        createdAt: String(r.created_at),
        state: String(r.state),
        deliveredAt: r.delivered_at as string | null,
        markedAt: r.marked_at as string | null,
        lastError: r.last_error as string | null,
      };
    });
}

function sameOperation(a: ClarificationDeliveryOperation, b: ClarificationDeliveryOperation): boolean {
  return (
    a.operationId === b.operationId &&
    a.sessionId === b.sessionId &&
    a.outboundMessageId === b.outboundMessageId &&
    a.messageText === b.messageText &&
    a.route.platformId === b.route.platformId &&
    a.route.channelType === b.route.channelType &&
    a.route.threadId === b.route.threadId &&
    a.requestIds.join(',') === b.requestIds.join(',')
  );
}

export function enqueueClarificationDelivery(
  input: QueueClarificationDeliveryInput,
  enqueueOutbound: EnqueueClarificationOutbound,
): QueueClarificationDeliveryResult {
  const operation = normalizeInput(input);
  const db = getWritableDb();
  const persisted = db.transaction((): { created: boolean; operation: ClarificationDeliveryOperation } => {
    const existing = loadOperationRows(operation.operationId);
    if (existing.length > 0) {
      if (!sameOperation(operationFromRows(existing), operation)) {
        throw new Error(`clarification delivery operation ${operation.operationId} conflicts with its durable ledger`);
      }
      return { created: false, operation: operationFromRows(existing) };
    }

    const placeholders = operation.requestIds.map(() => '?').join(', ');
    const requests = db
      .prepare(
        `SELECT id, question, asked_count, status
           FROM clarification_requests
          WHERE id IN (${placeholders})`,
      )
      .all(...operation.requestIds) as Array<{ id: number; question: string; asked_count: number; status: string }>;
    if (requests.length !== operation.requestIds.length) throw new Error('clarification request not found');
    if (requests.some((request) => request.status !== 'open' && request.status !== 'asked')) {
      throw new Error('only open or asked clarification requests can be queued');
    }

    const insert = db.prepare(
      `INSERT INTO clarification_delivery_ledger
         (operation_id, request_id, session_id, outbound_message_id, message_text,
          platform_id, channel_type, thread_id, question_hash, expected_asked_count,
          state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
    );
    for (const request of requests) {
      insert.run(
        operation.operationId,
        request.id,
        operation.sessionId,
        operation.outboundMessageId,
        operation.messageText,
        operation.route.platformId,
        operation.route.channelType,
        operation.route.threadId,
        hashQuestion(request.question),
        request.asked_count,
        operation.createdAt,
      );
    }
    return { created: true, operation };
  })();

  enqueueOutbound(persisted.operation);
  return { ...persisted.operation, created: persisted.created };
}

export interface ClarificationDeliveryReceiptStatus {
  operationId: string;
  outboundMessageId: string;
  status: string;
  deliveredAt: string | null;
}

export interface ClarificationDeliveryReceipt extends ClarificationDeliveryReceiptStatus {
  status: 'delivered';
  deliveredAt: string;
}

export interface ReconcileClarificationDeliveryResult {
  operationId: string;
  results: Array<{ requestId: number; result: ConfirmClarificationDeliveryResult }>;
}

export function reconcileClarificationDeliveryReceipt(
  receipt: Omit<ClarificationDeliveryReceipt, 'status'>,
  actor: string,
): ReconcileClarificationDeliveryResult {
  requireNonEmpty('operation_id', receipt.operationId);
  requireNonEmpty('outbound_message_id', receipt.outboundMessageId);
  const deliveredAt = requireIsoTimestamp('delivered_at', receipt.deliveredAt);
  const rows = loadOperationRows(receipt.operationId);
  if (rows.length === 0) return { operationId: receipt.operationId, results: [] };
  if (rows.some((row) => row.outboundMessageId !== receipt.outboundMessageId)) {
    throw new Error(`clarification delivery receipt does not match operation ${receipt.operationId}`);
  }
  return {
    operationId: receipt.operationId,
    results: rows.map((row) => ({
      requestId: row.requestId,
      result: confirmClarificationDelivery(
        { operationId: receipt.operationId, requestId: row.requestId, deliveredAt },
        actor,
      ),
    })),
  };
}

export interface ClarificationDeliveryLedgerRow extends LedgerRow {}

export function readClarificationDeliveryLedger(operationId: string): ClarificationDeliveryLedgerRow[] {
  requireNonEmpty('operation_id', operationId);
  return loadOperationRows(operationId);
}

function queuedRowIsStale(row: LedgerRow): ClarificationDeliverySkipReason | undefined {
  const request = getWritableDb()
    .prepare(`SELECT question, asked_count, status FROM clarification_requests WHERE id = ?`)
    .get(row.requestId) as { question: string; asked_count: number; status: string } | undefined;
  if (!request || (request.status !== 'open' && request.status !== 'asked')) return 'request_closed';
  const snapshot = getWritableDb()
    .prepare(
      `SELECT question_hash, expected_asked_count
         FROM clarification_delivery_ledger
        WHERE operation_id = ? AND request_id = ?`,
    )
    .get(row.operationId, row.requestId) as { question_hash: string; expected_asked_count: number } | undefined;
  if (!snapshot) return undefined;
  if (hashQuestion(request.question) !== snapshot.question_hash) return 'question_changed';
  if (request.asked_count !== snapshot.expected_asked_count) return 'asked_count_changed';
  return undefined;
}

export function readPendingClarificationDeliveryOperations(sessionId: string): ClarificationDeliveryOperation[] {
  requireNonEmpty('session_id', sessionId);
  const groups = new Map<string, LedgerRow[]>();
  for (const row of getWritableDb()
    .prepare(
      `SELECT operation_id, request_id, session_id, outbound_message_id, message_text,
              platform_id, channel_type, thread_id, created_at, state, delivered_at,
              marked_at, last_error
         FROM clarification_delivery_ledger
        WHERE session_id = ? AND state = 'queued'
        ORDER BY operation_id, request_id`,
    )
    .all(sessionId)
    .map((raw) => {
      const r = raw as Record<string, string | number | null>;
      return {
        operationId: String(r.operation_id),
        requestId: Number(r.request_id),
        sessionId: String(r.session_id),
        outboundMessageId: String(r.outbound_message_id),
        messageText: String(r.message_text),
        route: {
          platformId: r.platform_id as string | null,
          channelType: r.channel_type as string | null,
          threadId: r.thread_id as string | null,
        },
        createdAt: String(r.created_at),
        state: String(r.state),
        deliveredAt: r.delivered_at as string | null,
        markedAt: r.marked_at as string | null,
        lastError: r.last_error as string | null,
      } satisfies LedgerRow;
    })) {
    const group = groups.get(row.operationId) ?? [];
    group.push(row);
    groups.set(row.operationId, group);
  }
  return [...groups.values()].map(operationFromRows);
}

export function reenqueuePendingClarificationDeliveries(
  sessionId: string,
  enqueueOutbound: EnqueueClarificationOutbound,
  alreadyObservedOutboundIds: ReadonlySet<string> = new Set(),
  cancelOutbound?: (operation: ClarificationDeliveryOperation) => boolean,
): ClarificationDeliveryOperation[] {
  const reenqueued: ClarificationDeliveryOperation[] = [];
  for (const operation of readPendingClarificationDeliveryOperations(sessionId)) {
    const reason = loadOperationRows(operation.operationId)
      .filter((row) => row.state === 'queued')
      .map(queuedRowIsStale)
      .find((value) => value !== undefined);
    if (reason) {
      if (!cancelOutbound) throw new Error('clarification cancellation unavailable');
      if (!cancelOutbound(operation)) continue;
      getWritableDb()
        .prepare(
          `UPDATE clarification_delivery_ledger SET state = 'skipped', last_error = ?
          WHERE operation_id = ? AND state = 'queued'`,
        )
        .run(reason, operation.operationId);
      continue;
    }
    if (alreadyObservedOutboundIds.has(operation.outboundMessageId)) continue;
    enqueueOutbound(operation);
    reenqueued.push(operation);
  }
  return reenqueued;
}
