import { getOutboundDb, withInboundDbSnapshot } from './connection.js';

export interface ChatHistoryEntry {
  role: 'user' | 'assistant';
  timestamp: string;
  text: string;
}

function textOf(content: string): string {
  try {
    const parsed = JSON.parse(content) as { text?: unknown };
    return typeof parsed.text === 'string' ? parsed.text.trim() : '';
  } catch {
    return '';
  }
}

export function getRecentChatHistory(excludeInboundIds: readonly string[], limit: number): ChatHistoryEntry[] {
  const exclude = new Set(excludeInboundIds);
  const incoming = withInboundDbSnapshot((db) =>
    (
      db
        .prepare(
          `SELECT id, timestamp, content FROM messages_in
             WHERE kind IN ('chat', 'chat-sdk') ORDER BY timestamp DESC LIMIT ?`,
        )
        .all(limit + exclude.size) as Array<{ id: string; timestamp: string; content: string }>
    ).filter((row) => !exclude.has(row.id)),
  );
  const outgoing = getOutboundDb()
    .prepare(
      `SELECT timestamp, content FROM messages_out
         WHERE kind = 'chat' AND content NOT LIKE '%"agent_error":true%'
         ORDER BY timestamp DESC LIMIT ?`,
    )
    .all(limit) as Array<{ timestamp: string; content: string }>;

  const entries: ChatHistoryEntry[] = [
    ...incoming.map((row) => ({ role: 'user' as const, timestamp: row.timestamp, text: textOf(row.content) })),
    ...outgoing.map((row) => ({ role: 'assistant' as const, timestamp: row.timestamp, text: textOf(row.content) })),
  ].filter((entry) => entry.text !== '');
  entries.sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
  return entries.slice(-limit);
}
