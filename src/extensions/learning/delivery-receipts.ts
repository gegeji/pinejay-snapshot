import type Database from 'better-sqlite3';

import { STALE_RUNTIME_LEARNING_SUPPRESSION_ID } from './delivery-policy.js';

export interface DeliveryReceipt {
  status: string;
  platformMessageId: string | null;
  attempts: number | null;
  hasParts: boolean;
}

export type ReplyDelivery = 'delivered' | 'suppressed' | 'undelivered' | 'pending';

export const RECEIPT_GRACE_MS = 10 * 60_000;

function parseTime(value: string): number {
  return Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
}

export function readDeliveryReceipts(inbound: Database.Database): Map<string, DeliveryReceipt> {
  const receipts = new Map<string, DeliveryReceipt>();
  const withParts = new Set<string>();
  try {
    const parts = inbound.prepare('SELECT DISTINCT message_out_id FROM delivery_parts').all() as Array<{
      message_out_id: string;
    }>;
    for (const row of parts) withParts.add(row.message_out_id);
  } catch {}
  type Row = { message_out_id: string; platform_message_id: string | null; status: string; attempts?: number };
  let rows: Row[] = [];
  try {
    rows = inbound
      .prepare('SELECT message_out_id, platform_message_id, status, attempts FROM delivered')
      .all() as Row[];
  } catch {
    try {
      rows = inbound.prepare('SELECT message_out_id, platform_message_id, status FROM delivered').all() as Row[];
    } catch {}
  }
  for (const row of rows) {
    receipts.set(row.message_out_id, {
      status: row.status,
      platformMessageId: row.platform_message_id,
      attempts: typeof row.attempts === 'number' ? row.attempts : null,
      hasParts: withParts.has(row.message_out_id),
    });
  }
  return receipts;
}

function isDeliveredReceipt(receipt: DeliveryReceipt): boolean {
  return receipt.status === 'delivered' && receipt.platformMessageId !== STALE_RUNTIME_LEARNING_SUPPRESSION_ID;
}

function mayHaveReached(receipt: DeliveryReceipt): boolean {
  return receipt.hasParts || receipt.platformMessageId !== null || receipt.attempts === null || receipt.attempts > 0;
}

export function sessionReplyDelivery(
  receipts: ReadonlyMap<string, DeliveryReceipt>,
  outbound: Database.Database,
  nowMs: number,
): (row: { id: string; seq: number; timestamp: string }) => ReplyDelivery {
  let newestDeliveredSeq = Number.NEGATIVE_INFINITY;
  const deliverAfter = new Map<string, number>();
  try {
    const rows = outbound.prepare('SELECT id, seq, deliver_after FROM messages_out').all() as Array<{
      id: string;
      seq: number;
      deliver_after: string | null;
    }>;
    for (const row of rows) {
      const receipt = receipts.get(row.id);
      if (receipt && receipt.status === 'delivered' && row.seq > newestDeliveredSeq) newestDeliveredSeq = row.seq;
      const due = row.deliver_after ? parseTime(row.deliver_after) : Number.NaN;
      if (Number.isFinite(due)) deliverAfter.set(row.id, due);
    }
  } catch {}
  return (row) => {
    const receipt = receipts.get(row.id);
    if (receipt) {
      if (isDeliveredReceipt(receipt)) return 'delivered';
      if (receipt.status === 'delivered') return 'suppressed';
      if (receipt.status === 'cancelled' || receipt.status === 'failed') {
        return mayHaveReached(receipt) ? 'delivered' : 'undelivered';
      }
      return receipt.hasParts || receipt.platformMessageId !== null || receipt.status === 'blocked'
        ? 'delivered'
        : 'pending';
    }
    const due = deliverAfter.get(row.id);
    if (due !== undefined && due > nowMs) return 'pending';
    if (Number.isFinite(newestDeliveredSeq)) return row.seq < newestDeliveredSeq ? 'delivered' : 'pending';
    const at = parseTime(row.timestamp);
    return Number.isFinite(at) && nowMs - at < RECEIPT_GRACE_MS ? 'pending' : 'delivered';
  };
}
