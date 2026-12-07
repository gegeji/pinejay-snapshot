import type Database from 'better-sqlite3';

import { getDb } from '../../shared/db/connection.js';
import type { LearningStateUpdateInput } from './types.js';

export interface LearningDeliveryLedgerRow {
  operation_id: string;
  visible_message_out_id: string;
  state_command_message_out_id: string | null;
  course_key: string;
  learner_key: string;
  actor_user_id: string | null;
  session_id: string;
  in_reply_to: string | null;
  state_event: Exclude<LearningStateUpdateInput['event'], 'feedback_delivered'>;
  delivery_json: string;
  visible_status: 'prepared' | 'delivered';
  state_status: 'pending' | 'committed' | 'rejected';
  platform_message_id: string | null;
  state_error: string | null;
  provenance: 'runtime' | 'legacy_reconciliation';
  prepared_at: string;
  delivered_at: string | null;
  state_finalized_at: string | null;
  created_at: string;
}

function readLedgerRow(operationId: string, db: Database.Database): LearningDeliveryLedgerRow | null {
  return (
    (db.prepare('SELECT * FROM learning_delivery_ledger WHERE operation_id = ?').get(operationId) as
      LearningDeliveryLedgerRow | undefined) ?? null
  );
}

export function reserveLearningDelivery(args: {
  operationId: string;
  courseKey: string;
  learnerKey: string;
  actorUserId: string;
  sessionId: string;
  inReplyTo: string | null;
  update: LearningStateUpdateInput;
  now?: string;
  db?: Database.Database;
}): LearningDeliveryLedgerRow {
  const db = args.db ?? getDb();
  if (args.update.event === 'feedback_delivered') throw new Error('feedback uses its dedicated delivery path');
  const deliveryJson = JSON.stringify({ update: args.update, delivery: args.update.delivery ?? null });
  const existing = readLedgerRow(args.operationId, db);
  if (existing) {
    if (
      existing.visible_message_out_id !== args.operationId ||
      existing.course_key !== args.courseKey ||
      existing.learner_key !== args.learnerKey ||
      existing.actor_user_id !== args.actorUserId ||
      existing.session_id !== args.sessionId ||
      existing.in_reply_to !== args.inReplyTo ||
      existing.state_event !== args.update.event ||
      existing.delivery_json !== deliveryJson
    ) {
      throw new Error('learning delivery operation id was reused with different content');
    }
    return existing;
  }
  const now = args.now ?? new Date().toISOString();
  db.prepare(
    `INSERT INTO learning_delivery_ledger
       (operation_id, visible_message_out_id, state_command_message_out_id,
        course_key, learner_key, actor_user_id, session_id, in_reply_to, state_event,
        delivery_json, visible_status, state_status, provenance, prepared_at, created_at)
     VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'prepared', 'pending', 'runtime', ?, ?)`,
  ).run(
    args.operationId,
    args.operationId,
    args.courseKey,
    args.learnerKey,
    args.actorUserId,
    args.sessionId,
    args.inReplyTo,
    args.update.event,
    deliveryJson,
    now,
    now,
  );
  return readLedgerRow(args.operationId, db)!;
}

export function markLearningDeliveryVisible(args: {
  operationId: string;
  platformMessageId: string | null;
  now?: string;
  db?: Database.Database;
}): LearningDeliveryLedgerRow {
  const db = args.db ?? getDb();
  const now = args.now ?? new Date().toISOString();
  db.prepare(
    `UPDATE learning_delivery_ledger
        SET visible_status = 'delivered', platform_message_id = COALESCE(platform_message_id, ?),
            delivered_at = COALESCE(delivered_at, ?)
      WHERE operation_id = ?`,
  ).run(args.platformMessageId, now, args.operationId);
  const row = readLedgerRow(args.operationId, db);
  if (!row) throw new Error(`learning delivery ledger row not found: ${args.operationId}`);
  return row;
}

export function markLearningDeliveryStateCommitted(
  operationId: string,
  db: Database.Database = getDb(),
  now = new Date().toISOString(),
): LearningDeliveryLedgerRow {
  db.prepare(
    `UPDATE learning_delivery_ledger SET state_status = 'committed', state_error = NULL,
            state_finalized_at = COALESCE(state_finalized_at, ?)
      WHERE operation_id = ? AND state_status = 'pending'`,
  ).run(now, operationId);
  const row = readLedgerRow(operationId, db);
  if (!row) throw new Error(`learning delivery ledger row not found: ${operationId}`);
  if (row.state_status !== 'committed') {
    throw new Error(`learning delivery state is already terminal: ${row.state_status}`);
  }
  return row;
}

export function markLearningDeliveryStateRejected(
  operationId: string,
  error: string,
  db: Database.Database = getDb(),
  now = new Date().toISOString(),
): LearningDeliveryLedgerRow {
  db.prepare(
    `UPDATE learning_delivery_ledger SET state_status = 'rejected', state_error = ?,
            state_finalized_at = COALESCE(state_finalized_at, ?)
      WHERE operation_id = ? AND state_status = 'pending'`,
  ).run(error.slice(0, 2000), now, operationId);
  const row = readLedgerRow(operationId, db);
  if (!row) throw new Error(`learning delivery ledger row not found: ${operationId}`);
  if (row.state_status !== 'rejected') {
    throw new Error(`learning delivery state is already terminal: ${row.state_status}`);
  }
  return row;
}

export function getLearningDelivery(
  operationId: string,
  db: Database.Database = getDb(),
): LearningDeliveryLedgerRow | null {
  return readLedgerRow(operationId, db);
}
