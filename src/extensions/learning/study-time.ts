import Database from 'better-sqlite3';

import { readDeliveryReceipts, sessionReplyDelivery } from './delivery-receipts.js';

export const STUDY_GAP_LIMIT_MS = 10 * 60_000;
const WINDOW_MS = 7 * 86_400_000;

export interface CourseStudyTime {
  last7dMinutes: number | null;
}

interface SessionRef {
  id: string;
  agent_group_id: string;
}

export function sumStudyGaps(
  timesMs: readonly number[],
  windowStartMs: number,
  gapLimitMs = STUDY_GAP_LIMIT_MS,
): number {
  const inWindow = timesMs.filter((t) => t >= windowStartMs).sort((a, b) => a - b);
  let total = 0;
  for (let i = 1; i < inWindow.length; i++) {
    const gap = inWindow[i] - inWindow[i - 1];
    if (gap <= gapLimitMs) total += gap;
  }
  return total;
}

function readTimes(
  file: string,
  sql: string,
  isConversation: (content: string) => boolean,
  received?: (row: { id: string; seq: number; timestamp: string }, db: Database.Database) => boolean,
): number[] {
  let db: Database.Database | null = null;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    const rows = db.prepare(sql).all() as Array<{ id: string; seq: number; timestamp: string; content: string }>;
    const times: number[] = [];
    for (const row of rows) {
      const t = Date.parse(row.timestamp.includes('T') ? row.timestamp : `${row.timestamp.replace(' ', 'T')}Z`);
      if (Number.isFinite(t) && isConversation(row.content) && (!received || received(row, db))) times.push(t);
    }
    return times;
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

function readReceipts(file: string): ReturnType<typeof readDeliveryReceipts> {
  let db: Database.Database | null = null;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    return readDeliveryReceipts(db);
  } catch {
    return new Map();
  } finally {
    db?.close();
  }
}

export function courseStudyTime(
  sessions: readonly SessionRef[],
  sessionDirFor: (agentGroupId: string, sessionId: string) => string,
  isConversation: (content: string) => boolean,
  nowMs: number,
): CourseStudyTime {
  const times: number[] = [];
  for (const session of sessions) {
    const dir = sessionDirFor(session.agent_group_id, session.id);
    times.push(
      ...readTimes(
        `${dir}/inbound.db`,
        "SELECT id, seq, timestamp, content FROM messages_in WHERE kind IN ('chat', 'chat-sdk')",
        isConversation,
      ),
    );
    const receipts = readReceipts(`${dir}/inbound.db`);
    let deliveryOf: ReturnType<typeof sessionReplyDelivery> | null = null;
    times.push(
      ...readTimes(
        `${dir}/outbound.db`,
        "SELECT id, seq, timestamp, content FROM messages_out WHERE kind IN ('chat', 'chat-sdk')",
        isConversation,
        (row, outbound) => {
          deliveryOf ??= sessionReplyDelivery(receipts, outbound, nowMs);
          return deliveryOf(row) === 'delivered';
        },
      ),
    );
  }
  if (times.length === 0) return { last7dMinutes: null };
  return { last7dMinutes: sumStudyGaps(times, nowMs - WINDOW_MS) / 60_000 };
}
