import type Database from 'better-sqlite3';

import type { InboundTurnView, SessionChatTurn, SessionReply, TaskRow } from '../contracts/host-capabilities.js';

function chatText(content: string): string | null {
  try {
    const parsed = JSON.parse(content) as { text?: unknown };
    return typeof parsed.text === 'string' ? parsed.text : null;
  } catch {
    return null;
  }
}

export function chatTurnsOf(inbound: Database.Database | null, outbound: Database.Database | null): SessionChatTurn[] {
  const turns: SessionChatTurn[] = [];
  const collect = (db: Database.Database | null, table: string, role: SessionChatTurn['role']) => {
    if (!db) return;
    const rows = db
      .prepare(`SELECT timestamp, content FROM ${table} WHERE kind = 'chat' ORDER BY timestamp ASC`)
      .all() as Array<{ timestamp: string; content: string }>;
    for (const row of rows) {
      const text = chatText(row.content);
      if (text !== null) turns.push({ role, text, timestamp: row.timestamp });
    }
  };
  collect(inbound, 'messages_in', 'user');
  collect(outbound, 'messages_out', 'assistant');
  turns.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return turns;
}

export function processingTasksOf(inbound: Database.Database, outbound: Database.Database): TaskRow[] {
  const processing = outbound
    .prepare(`SELECT message_id FROM processing_ack WHERE status = 'processing'`)
    .all() as Array<{ message_id: string }>;
  const task = inbound.prepare(`SELECT * FROM messages_in WHERE id = ? AND kind = 'task'`);
  const rows: TaskRow[] = [];
  for (const { message_id } of processing) {
    const row = task.get(message_id) as
      | { id: string; series_id?: string | null; status?: string | null; recurrence?: string | null; content: string }
      | undefined;
    if (!row) continue;
    rows.push({
      id: row.id,
      seriesId: row.series_id ?? null,
      status: row.status ?? 'pending',
      recurrence: row.recurrence ?? null,
      content: row.content,
    });
  }
  return rows;
}

export function processingClaimIdsOf(outbound: Database.Database): string[] {
  return (
    outbound
      .prepare(`SELECT message_id FROM processing_ack WHERE status = 'processing' ORDER BY status_changed, message_id`)
      .all() as Array<{ message_id: string }>
  ).map((row) => row.message_id);
}

export function replyCountOf(outbound: Database.Database, inReplyTo: string): number {
  const row = outbound
    .prepare(
      `SELECT COUNT(*) AS n FROM messages_out
        WHERE kind = 'chat' AND in_reply_to = ? AND json_extract(content, '$.operation') IS NULL`,
    )
    .get(inReplyTo) as { n: number };
  return row.n;
}

export function repliesOf(outbound: Database.Database, inReplyTo: string): SessionReply[] {
  return outbound
    .prepare(
      `SELECT id, timestamp, content FROM messages_out
        WHERE kind = 'chat' AND in_reply_to = ? AND json_extract(content, '$.operation') IS NULL
        ORDER BY seq ASC`,
    )
    .all(inReplyTo) as SessionReply[];
}

export function proactiveSendsSinceOf(
  inbound: Database.Database | null,
  outbound: Database.Database | null,
  sinceIso: string,
): number {
  if (!inbound) return 0;
  const dueSince = new Date(Date.parse(sinceIso) - 2 * 86_400_000).toISOString();
  const recorded = (
    inbound
      .prepare(
        `SELECT COUNT(*) AS n FROM messages_in
          WHERE kind = 'chat' AND json_extract(content, '$.proactive_record') IS NOT NULL AND timestamp >= ?`,
      )
      .get(sinceIso) as { n: number }
  ).n;
  if (!outbound) return recorded;
  const ids = (
    inbound
      .prepare(
        `SELECT id FROM messages_in
          WHERE kind = 'task' AND json_extract(content, '$.proactive') IS NOT NULL
            AND (process_after IS NULL OR process_after >= ?)`,
      )
      .all(dueSince) as Array<{ id: string }>
  ).map((row) => row.id);
  if (ids.length === 0) return recorded;
  const sent = (
    outbound
      .prepare(
        `SELECT COUNT(*) AS n FROM messages_out
          WHERE kind = 'chat' AND timestamp >= ? AND json_extract(content, '$.operation') IS NULL
            AND in_reply_to IN (${ids.map(() => '?').join(', ')})`,
      )
      .get(sinceIso, ...ids) as { n: number }
  ).n;
  return recorded + sent;
}

function hasTable(db: Database.Database, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

export function inboundTurnOf(inbound: Database.Database, messageId: string): InboundTurnView | null {
  const row = inbound
    .prepare('SELECT id, kind, status, content, platform_id, channel_type, thread_id FROM messages_in WHERE id = ?')
    .get(messageId) as
    | {
        id: string;
        kind: string;
        status: string | null;
        content: string;
        platform_id: string | null;
        channel_type: string | null;
        thread_id: string | null;
      }
    | undefined;
  if (!row) return null;
  let authority: InboundTurnView['authority'] = null;
  if (hasTable(inbound, 'learning_turn_authority')) {
    const record = inbound
      .prepare('SELECT actor_user_id, inbound_seq FROM learning_turn_authority WHERE inbound_message_id = ?')
      .get(messageId) as { actor_user_id: string; inbound_seq: number } | undefined;
    if (record && namedSender(row.content) === record.actor_user_id) {
      const newer = inbound
        .prepare('SELECT 1 AS found FROM learning_turn_authority WHERE inbound_seq > ? LIMIT 1')
        .get(record.inbound_seq);
      authority = { actorUserId: record.actor_user_id, superseded: Boolean(newer) };
    }
  }
  return {
    id: row.id,
    kind: row.kind,
    status: row.status ?? 'pending',
    content: row.content,
    route: { platformId: row.platform_id, channelType: row.channel_type, threadId: row.thread_id },
    authority,
  };
}

function namedSender(content: string): string | null {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    const sender = parsed.sender;
    if (sender && typeof sender === 'object' && !Array.isArray(sender)) {
      const userId = (sender as Record<string, unknown>).user_id;
      if (typeof userId === 'string' && userId.length > 0) return userId;
    }
    return typeof parsed.senderId === 'string' ? parsed.senderId : null;
  } catch {
    return null;
  }
}
