import { getOutboundDb, withInboundDbSnapshot } from '../../core/db/connection.js';

export interface WindowMessage {
  readonly seq: number;
  readonly role: 'user' | 'assistant';
  readonly timestamp: string;
  readonly text: string;
}

export interface ConversationWindowBounds {
  readonly fromSeq?: number;
  readonly throughSeq?: number;
}

export const MAX_WINDOW_MESSAGES = 60;

export const MAX_MESSAGE_CHARS = 2_000;

const FALLBACK_PER_DIRECTION = 20;

type Row = { seq: number; timestamp: string; content: string };

const HUMAN_ROW_FILTER = `kind IN ('chat','chat-sdk') AND (channel_type IS NULL OR channel_type <> 'agent')`;

function boundsClause(bounds: ConversationWindowBounds): { sql: string; params: number[] } {
  const parts: string[] = [];
  const params: number[] = [];
  if (bounds.fromSeq !== undefined) {
    parts.push('seq > ?');
    params.push(bounds.fromSeq);
  }
  if (bounds.throughSeq !== undefined) {
    parts.push('seq <= ?');
    params.push(bounds.throughSeq);
  }
  return { sql: parts.map((part) => ` AND ${part}`).join(''), params };
}

export function rowText(content: string): string {
  try {
    const parsed = JSON.parse(content) as { text?: unknown };
    return typeof parsed?.text === 'string' ? parsed.text : content;
  } catch {
    return content;
  }
}

export interface ConversationWindow {
  readonly messages: WindowMessage[];
  readonly analyzedThroughSeq?: number;
}

export function loadConversationWindow(bounds: ConversationWindowBounds): ConversationWindow {
  const range = boundsClause(bounds);
  const fallback = bounds.fromSeq === undefined;
  const limit = fallback ? FALLBACK_PER_DIRECTION : MAX_WINDOW_MESSAGES + 1;
  const query = (table: 'messages_in' | 'messages_out') =>
    `SELECT seq, timestamp, content FROM ${table}
     WHERE seq IS NOT NULL AND ${HUMAN_ROW_FILTER}${range.sql}
     ORDER BY seq ${fallback ? 'DESC' : 'ASC'} LIMIT ${limit}`;

  const inbound = withInboundDbSnapshot((db) => db.prepare(query('messages_in')).all(...range.params) as Row[]);
  const outbound = getOutboundDb()
    .prepare(query('messages_out'))
    .all(...range.params) as Row[];

  const all = [
    ...inbound.map((row) => ({ row, role: 'user' as const })),
    ...outbound.map((row) => ({ row, role: 'assistant' as const })),
  ].sort((a, b) => a.row.seq - b.row.seq);
  const kept = fallback ? all.slice(-MAX_WINDOW_MESSAGES) : all.slice(0, MAX_WINDOW_MESSAGES);
  const truncated = !fallback && all.length > MAX_WINDOW_MESSAGES;

  const messages = kept
    .map(({ row, role }) => ({
      seq: row.seq,
      role,
      timestamp: row.timestamp,
      text: rowText(row.content).slice(0, MAX_MESSAGE_CHARS),
    }))
    .filter((message) => message.text.trim().length > 0);
  const analyzedThroughSeq = truncated ? kept[kept.length - 1].row.seq : bounds.throughSeq;
  return { messages, ...(analyzedThroughSeq !== undefined ? { analyzedThroughSeq } : {}) };
}
