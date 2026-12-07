import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

export function migrationTextCopyFields(
  channelType: string,
  rawContent: unknown,
): { senderUserId: string | null; text: string; attachments: { type: string | null; name: string | null }[] } | null {
  let content: Record<string, unknown> | null = null;
  try {
    content = record(typeof rawContent === 'string' ? JSON.parse(rawContent) : rawContent);
  } catch {
    content = null;
  }
  if (!content) return { senderUserId: null, text: '', attachments: [] };
  const sender = record(content.sender);
  const author = record(content.author);
  if (sender?.is_bot === true || sender?.isBot === true || author?.isBot === true || author?.bot === true) return null;
  const raw = str(sender?.user_id) ?? str(sender?.userId) ?? str(content.senderId) ?? str(author?.userId);
  const attachments = Array.isArray(content.attachments)
    ? content.attachments
        .map(record)
        .filter((item): item is Record<string, unknown> => item !== null)
        .map((item) => ({
          type: str(item.type) ?? str(item.kind) ?? str(item.mimeType) ?? str(item.mime_type),
          name: str(item.name) ?? str(item.filename) ?? str(item.fileName) ?? str(item.file_name),
        }))
    : [];
  return {
    senderUserId: raw ? (raw.includes(':') ? raw : `${channelType}:${raw}`) : null,
    text: typeof content.text === 'string' ? content.text : '',
    attachments,
  };
}

export const migration140CreateInboundTextCopiesFromJournal: Migration = {
  version: 140,
  name: 'inbound-text-copies',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS inbound_text_copies (
        idem_key            TEXT PRIMARY KEY,
        channel_type        TEXT NOT NULL,
        platform_id         TEXT NOT NULL,
        thread_id           TEXT,
        platform_message_id TEXT NOT NULL,
        sender_user_id      TEXT,
        text                TEXT NOT NULL,
        attachments         TEXT NOT NULL DEFAULT '[]',
        received_at         TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_inbound_text_copies_message ON inbound_text_copies(platform_message_id);
      CREATE TABLE IF NOT EXISTS inbound_text_copy_sessions (
        session_id         TEXT NOT NULL,
        session_message_id TEXT NOT NULL,
        agent_group_id     TEXT NOT NULL,
        idem_key           TEXT NOT NULL,
        PRIMARY KEY (session_id, session_message_id)
      ) WITHOUT ROWID;
    `);
    const journal = db
      .prepare(
        `SELECT idem_key, channel_type, platform_id, thread_id, platform_message_id, payload, received_at
         FROM inbound_journal WHERE status <> 'dead'`,
      )
      .all() as {
      idem_key: string;
      channel_type: string;
      platform_id: string;
      thread_id: string | null;
      platform_message_id: string;
      payload: string;
      received_at: string;
    }[];
    const insert = db.prepare(
      `INSERT OR IGNORE INTO inbound_text_copies
         (idem_key, channel_type, platform_id, thread_id, platform_message_id, sender_user_id, text, attachments, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const row of journal) {
      let content: unknown = null;
      try {
        content = record(record(JSON.parse(row.payload))?.message)?.content ?? null;
      } catch {
        content = null;
      }
      const fields = migrationTextCopyFields(row.channel_type, content);
      if (!fields) continue;
      insert.run(
        row.idem_key,
        row.channel_type,
        row.platform_id,
        row.thread_id,
        row.platform_message_id,
        fields.senderUserId,
        fields.text,
        JSON.stringify(fields.attachments),
        row.received_at,
      );
    }
  },
};
