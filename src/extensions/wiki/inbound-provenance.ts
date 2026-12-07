import { getDb } from '../../shared/db/connection.js';
import { getLogicalChannelForBinding } from '../../shared/db/logical-channels.js';
import { getMessagingGroupByPlatform } from '../../shared/db/messaging-groups.js';
import {
  inboundTextCopiesByPlatformMessageId,
  inboundTextCopyForSessionMessage,
  type InboundTextCopy,
} from '../../shared/db/inbound-text-copies.js';
import { getSession } from '../../shared/db/sessions.js';

export interface HostInboundRecord {
  readonly senderUserId: string | null;
  readonly senderIsBot: boolean;
  readonly receivedAt: string;
  readonly text: string;
}

export type HostInboundLookup = (sessionId: string, platformMessageId: string) => HostInboundRecord | null;

interface JournalRow {
  channel_type: string;
  platform_id: string;
  thread_id: string | null;
  payload: string;
  status: string;
  received_at: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

export function senderFromPayload(
  channelType: string,
  payload: string,
): { userId: string | null; isBot: boolean; text: string } {
  let content: Record<string, unknown> | null = null;
  try {
    const event = record(JSON.parse(payload));
    const message = record(event?.message);
    const raw = message?.content;
    content = record(typeof raw === 'string' ? JSON.parse(raw) : raw);
  } catch {
    content = null;
  }
  if (!content) return { userId: null, isBot: false, text: '' };
  const sender = record(content.sender);
  const author = record(content.author);
  const raw = text(sender?.user_id) ?? text(content.senderId) ?? text(author?.userId);
  const userId = raw ? (raw.includes(':') ? raw : `${channelType}:${raw}`) : null;
  const isBot = sender?.is_bot === true || sender?.isBot === true || author?.isBot === true || author?.bot === true;
  return { userId, isBot, text: text(content.text) ?? '' };
}

export function endpointServesSession(
  session: { messaging_group_id: string | null; thread_id: string | null; logical_channel_id?: string | null },
  row: Pick<JournalRow, 'channel_type' | 'platform_id' | 'thread_id'>,
): boolean {
  const logical = getLogicalChannelForBinding(row.channel_type, row.platform_id, row.thread_id);
  if (logical) return !!session.logical_channel_id && logical.channel.id === session.logical_channel_id;
  const group = getMessagingGroupByPlatform(row.channel_type, row.platform_id);
  return (
    !!group &&
    group.id === session.messaging_group_id &&
    (session.thread_id === null || session.thread_id === row.thread_id)
  );
}

export const hostInboundRecord: HostInboundLookup = (sessionId, platformMessageId) => {
  const session = getSession(sessionId);
  if (!session) return null;
  const rows = getDb()
    .prepare(
      `SELECT channel_type, platform_id, thread_id, payload, status, received_at
       FROM inbound_journal WHERE platform_message_id = ? AND status <> 'dead'`,
    )
    .all(platformMessageId) as JournalRow[];
  const row = rows.find((candidate) => endpointServesSession(session, candidate));
  if (!row) return null;
  const sender = senderFromPayload(row.channel_type, row.payload);
  return { senderUserId: sender.userId, senderIsBot: sender.isBot, receivedAt: row.received_at, text: sender.text };
};

export type HostTextCopyLookup = (
  location: { agentGroupId: string; sessionId: string },
  sessionMessageId: string,
) => InboundTextCopy | null;

export const hostTextCopyLookup: HostTextCopyLookup = (location, sessionMessageId) => {
  const direct = inboundTextCopyForSessionMessage(location.sessionId, sessionMessageId);
  if (direct) return direct;
  const session = getSession(location.sessionId);
  if (!session) return null;
  const suffix = `:${location.agentGroupId}`;
  const platformMessageId = sessionMessageId.endsWith(suffix)
    ? sessionMessageId.slice(0, -suffix.length)
    : sessionMessageId;
  return (
    inboundTextCopiesByPlatformMessageId(platformMessageId).find((copy) =>
      endpointServesSession(session, {
        channel_type: copy.channelType,
        platform_id: copy.platformId,
        thread_id: copy.threadId,
      }),
    ) ?? null
  );
};
