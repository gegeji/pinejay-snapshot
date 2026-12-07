import type Database from 'better-sqlite3';

import type { InboundEvent } from '../channels/adapter.js';
import { getDb } from './connection.js';
import { log } from '../log.js';

export interface InboundTextCopy {
  readonly idemKey: string;
  readonly channelType: string;
  readonly platformId: string;
  readonly threadId: string | null;
  readonly platformMessageId: string;
  readonly senderUserId: string | null;
  readonly text: string;
  readonly attachments: readonly { type: string | null; name: string | null }[];
  readonly receivedAt: string;
}

interface CopyRow {
  idem_key: string;
  channel_type: string;
  platform_id: string;
  thread_id: string | null;
  platform_message_id: string;
  sender_user_id: string | null;
  text: string;
  attachments: string;
  received_at: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

export function textCopyFields(
  channelType: string,
  rawContent: unknown,
): Pick<InboundTextCopy, 'senderUserId' | 'text' | 'attachments'> | null {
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

function writeCopy(db: Database.Database, key: string, event: InboundEvent, receivedAt: string, replace: boolean) {
  const fields = textCopyFields(event.channelType, event.message.content);
  if (!fields) return;
  db.prepare(
    `INSERT INTO inbound_text_copies
       (idem_key, channel_type, platform_id, thread_id, platform_message_id, sender_user_id, text, attachments, received_at)
     VALUES (@idem_key, @channel_type, @platform_id, @thread_id, @platform_message_id, @sender_user_id, @text, @attachments, @received_at)
     ON CONFLICT(idem_key) DO ${replace ? 'UPDATE SET sender_user_id = excluded.sender_user_id, text = excluded.text, attachments = excluded.attachments' : 'NOTHING'}`,
  ).run({
    idem_key: key,
    channel_type: event.channelType,
    platform_id: event.platformId,
    thread_id: event.threadId,
    platform_message_id: event.message.id,
    sender_user_id: fields.senderUserId,
    text: fields.text,
    attachments: JSON.stringify(fields.attachments),
    received_at: receivedAt,
  });
}

export function recordInboundTextCopy(
  key: string,
  event: InboundEvent,
  receivedAt: string,
  options: { replace?: boolean } = {},
): void {
  try {
    writeCopy(getDb(), key, event, receivedAt, options.replace === true);
  } catch (err) {
    log.warn('Inbound text copy could not be written', { key, err });
  }
}

export function discardInboundTextCopy(key: string): void {
  try {
    getDb().prepare('DELETE FROM inbound_text_copies WHERE idem_key = ?').run(key);
  } catch (err) {
    log.warn('Inbound text copy could not be discarded', { key, err });
  }
}

export function pruneUnwiredInboundTextCopies(beforeIso: string): number {
  return getDb()
    .prepare(
      `DELETE FROM inbound_text_copies AS c
        WHERE c.received_at < @before
          AND c.idem_key NOT IN (SELECT idem_key FROM inbound_text_copy_sessions)
          AND NOT EXISTS (
            SELECT 1 FROM logical_channel_bindings b
             WHERE b.channel_type = c.channel_type AND b.platform_id = c.platform_id)
          AND NOT EXISTS (
            SELECT 1 FROM messaging_groups mg JOIN messaging_group_agents a ON a.messaging_group_id = mg.id
             WHERE mg.channel_type = c.channel_type AND mg.platform_id = c.platform_id)`,
    )
    .run({ before: beforeIso }).changes;
}

export function recordInboundCopySession(
  key: string,
  input: { sessionId: string; agentGroupId: string; sessionMessageId: string },
): void {
  try {
    getDb()
      .prepare(
        `INSERT OR IGNORE INTO inbound_text_copy_sessions (session_id, session_message_id, agent_group_id, idem_key)
         VALUES (?, ?, ?, ?)`,
      )
      .run(input.sessionId, input.sessionMessageId, input.agentGroupId, key);
  } catch (err) {
    log.warn('Inbound text copy session could not be recorded', { key, sessionId: input.sessionId, err });
  }
}

function toCopy(row: CopyRow): InboundTextCopy {
  return {
    idemKey: row.idem_key,
    channelType: row.channel_type,
    platformId: row.platform_id,
    threadId: row.thread_id,
    platformMessageId: row.platform_message_id,
    senderUserId: row.sender_user_id,
    text: row.text,
    attachments: JSON.parse(row.attachments) as InboundTextCopy['attachments'],
    receivedAt: row.received_at,
  };
}

export function inboundTextCopyForSessionMessage(sessionId: string, sessionMessageId: string): InboundTextCopy | null {
  const row = getDb()
    .prepare(
      `SELECT c.* FROM inbound_text_copy_sessions s JOIN inbound_text_copies c ON c.idem_key = s.idem_key
       WHERE s.session_id = ? AND s.session_message_id = ?`,
    )
    .get(sessionId, sessionMessageId) as CopyRow | undefined;
  return row ? toCopy(row) : null;
}

export function inboundTextCopiesByPlatformMessageId(platformMessageId: string): InboundTextCopy[] {
  return (
    getDb()
      .prepare('SELECT * FROM inbound_text_copies WHERE platform_message_id = ?')
      .all(platformMessageId) as CopyRow[]
  ).map(toCopy);
}
