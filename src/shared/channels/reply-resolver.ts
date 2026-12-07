import type { CanonicalReply } from './canonical-message.js';

export interface RawReplyProjection {
  id?: string;
  text?: string;
  sender?: string;
}

const UNRESOLVED_REASON = 'Quoted message text was not available in raw payload or local cache';
const TELEGRAM_TOPIC_ROOT_REASON = 'Telegram supplied the topic root as reply_to_message with no quoted text';

function nonBlank(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? value : null;
}

function isTelegramTopicRootReply(input: {
  channelType: string;
  threadId: string | null;
  rawReplyId: string;
}): boolean {
  if (input.channelType !== 'telegram' || !input.threadId?.startsWith('telegram:')) return false;
  return input.threadId.slice('telegram:'.length) === input.rawReplyId;
}

export function resolveReplyContext(input: {
  channelType: string;
  platformId: string;
  threadId: string | null;
  rawReply: RawReplyProjection | null;
  lookupCache: (key: { platformMessageId: string }) => { sender: string | null; text: string | null } | null;
}): CanonicalReply | undefined {
  if (!input.rawReply) return undefined;

  const rawSender = input.rawReply.sender ?? null;
  const rawReplyId = nonBlank(input.rawReply.id);
  if (!rawReplyId) {
    return {
      status: 'unresolved',
      platform_message_id: null,
      sender: rawSender,
      text: null,
      reason: UNRESOLVED_REASON,
    };
  }

  const rawText = nonBlank(input.rawReply.text);
  if (rawText) {
    return {
      status: 'resolved',
      platform_message_id: rawReplyId,
      sender: rawSender,
      text: rawText,
      source: 'raw',
    };
  }

  const cached = input.lookupCache({ platformMessageId: rawReplyId });
  const cachedText = nonBlank(cached?.text);
  if (cachedText) {
    return {
      status: 'resolved',
      platform_message_id: rawReplyId,
      sender: cached?.sender ?? rawSender,
      text: cachedText,
      source: 'cache',
    };
  }

  if (isTelegramTopicRootReply({ channelType: input.channelType, threadId: input.threadId, rawReplyId })) {
    return {
      status: 'topic_root',
      platform_message_id: rawReplyId,
      sender: rawSender,
      text: null,
      reason: TELEGRAM_TOPIC_ROOT_REASON,
    };
  }

  return {
    status: 'unresolved',
    platform_message_id: rawReplyId,
    sender: rawSender,
    text: null,
    reason: UNRESOLVED_REASON,
  };
}
