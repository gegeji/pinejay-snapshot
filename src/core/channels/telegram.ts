import { createTelegramAdapter } from '@chat-adapter/telegram';
import path from 'path';
import { z } from 'zod';

import { createTelegramProgress, telegramPreviewEnabled } from './telegram-progress.js';
import { applyLinkPreviewChoiceToAdapter, withLinkPreviewChoice } from './telegram-link-preview.js';
import { DATA_DIR } from '../../shared/config.js';

import {
  DeadTargetDeliveryError,
  PermanentDeliveryError,
  RetryAfterDeliveryError,
} from '../delivery/delivery-errors.js';
import { readEnvFile } from '../../shared/env.js';
import { log } from '../../shared/log.js';
import {
  createMessagingGroup,
  getMessagingGroupByPlatform,
  runMessagingRegistrationTransaction,
  updateMessagingGroup,
} from '../../shared/db/messaging-groups.js';
import { getTopicTitle } from '../../shared/db/telegram-topic-titles.js';
import { grantRole, hasAnyOwner } from '../permissions/db/user-roles.js';
import { upsertUser } from '../permissions/db/users.js';
import { isQuestionCard } from '../../shared/channels/ask-question.js';
import { createChatSdkBridge, type CommandContext, type ReplyContext } from './chat-sdk-bridge.js';
import { takeOverTelegramCallbackAnswers } from './telegram-callback-answer.js';
import { installForumTopicTap } from './telegram-topic-tap.js';
import {
  sanitizeTelegramLegacyMarkdown,
  sanitizeTelegramLegacyMarkdownWithSafety,
} from '../../shared/channels/telegram-markdown-sanitize.js';
import { classifyTelegramDeliveryError } from '../../shared/channels/telegram-dead-target.js';
import { parseTelegramRetryAfterMs } from '../../shared/channels/telegram-retry-after.js';
import {
  decodeSentMessageId,
  decodeTelegramErrorReply,
  isRecord,
  isTelegramOkReply,
  lenient,
  sendTelegramComposition,
  toTelegramMedia,
} from './telegram-media.js';
import {
  buildTelegramRichMediaForm,
  planTelegramRichMedia,
  richMediaCandidate,
  type TelegramRichMediaPlan,
} from './telegram-rich-media.js';
import {
  compileTelegramRichMarkdown,
  degradeTelegramRichBlocks,
  isTelegramRichFormattingRejection,
  isTelegramRichMediaRejection,
  TELEGRAM_RICH_MAX_CODEPOINTS,
} from '../../shared/channels/telegram-rich-message.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { registerChannelAdapter } from '../../shared/channels/channel-registry.js';
import type {
  ChannelAdapter,
  ChannelSetup,
  InboundMessage,
  OutboundFile,
  PlatformCallPart,
  PlatformCallReceiptController,
} from '../../shared/channels/adapter.js';
import {
  completePairingRegistration,
  extractCode,
  extractPairingCandidateCode,
  failPairingRegistration,
  readPairingCandidateState,
  tryClaimPairingInCurrentTransaction,
  type PairingMessageState,
  type PairingRecord,
} from '../../shared/channels/telegram-pairing.js';
import {
  handleTelegramCallback,
  isClaimedTelegramCallback,
  type AnswerCallbackQueryArgs,
  type EditMessageTextArgs,
  type EditMessageReplyMarkupArgs,
  type TelegramCallbackQuery,
} from './telegram-callback.js';

function sendPlatformCallWithReceipt(
  controller: PlatformCallReceiptController | undefined,
  part: PlatformCallPart,
  call: () => Promise<string | undefined>,
): Promise<string | undefined> {
  return controller ? controller.send(part, call) : call();
}

/**
 * @chat-adapter/telegram's own hard message-length cap (its internal
 * `TELEGRAM_MESSAGE_LIMIT`, not exported so it's mirrored here). The rich-text
 * send path has its own, much larger ceiling (TELEGRAM_RICH_MAX_CODEPOINTS,
 * 32768 codepoints) and is unaffected by this constant — this only bounds the
 * legacy/plain `bridge.deliver()` path (routeTelegramRichOrLegacy's
 * legacyDeliver, and any direct bridge.deliver call when the rich-text kill
 * switch is off). Without a matching `maxTextLength` on the bridge, that path
 * silently truncated anything over 4096 chars instead of splitting it: the
 * vendored adapter's own oversize handler is a hard `text.slice(0, limit) +
 * ellipsis`, no multi-message emission, no error surfaced anywhere.
 */
const TELEGRAM_LEGACY_MESSAGE_LIMIT = 4096;
const REDACTED_TELEGRAM_CONTROL_TEXT = '[redacted Telegram control candidate]';

function contentRecord(content: unknown): Record<string, unknown> | undefined {
  return isRecord(content) ? content : undefined;
}

function redactTelegramControlCandidate(message: InboundMessage): InboundMessage {
  const content = isRecord(message.content) ? message.content : {};
  return {
    ...message,
    content: { ...content, text: REDACTED_TELEGRAM_CONTROL_TEXT },
    replayDisposition: 'discard',
  };
}

const telegramId = lenient(z.union([z.number(), z.string()]));
const rawChat = z.object({ id: telegramId, title: lenient(z.string()) });
const topicMark = z.object({ name: lenient(z.string()) });
const repliedMessage = z.object({
  message_id: telegramId,
  chat: lenient(rawChat),
  text: lenient(z.string()),
  caption: lenient(z.string()),
  from: lenient(z.object({ first_name: lenient(z.string()), username: lenient(z.string()) })),
  sender_chat: lenient(rawChat),
  forum_topic_created: lenient(topicMark),
});
const rawMessage = z.object({
  chat: lenient(rawChat),
  message_thread_id: telegramId,
  message_id: telegramId,
  date: lenient(z.number()),
  text: lenient(z.string()),
  caption: lenient(z.string()),
  quote: z.unknown().optional(),
  forum_topic_created: lenient(topicMark),
  forum_topic_edited: lenient(topicMark),
  reply_to_message: lenient(repliedMessage),
});
type RawTelegramMessage = z.infer<typeof rawMessage>;

function readRawMessage(raw: unknown): RawTelegramMessage {
  const decoded = rawMessage.safeParse(raw);
  return decoded.success ? decoded.data : {};
}

function telegramMessagePlatformId(chatId: unknown, messageId: unknown): string | undefined {
  if (chatId == null || messageId == null) return undefined;
  return `${String(chatId)}:${String(messageId)}`;
}

export function extractTopicContext(input: unknown): string | null {
  const raw = readRawMessage(input);
  const created = raw.forum_topic_created?.name;
  if (typeof created === 'string' && created.trim()) return created.trim();
  const edited = raw.forum_topic_edited?.name;
  if (typeof edited === 'string' && edited.trim()) return edited.trim();

  const backfill = raw.reply_to_message?.forum_topic_created?.name;
  if (typeof backfill !== 'string' || !backfill.trim()) return null;
  const chatId = raw.chat?.id;
  const topicId = raw.message_thread_id;
  if (chatId != null && topicId != null) {
    const threadId = `telegram:${chatId}:${topicId}`;
    if (getTopicTitle(threadId) !== undefined) return null;
  }
  return backfill.trim();
}

function richTextPlain(node: unknown): string {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(richTextPlain).join('');
  if (isRecord(node)) {
    if ('text' in node) return richTextPlain(node.text);
    if (typeof node.expression === 'string') return node.expression;
  }
  return '';
}

function selectedQuote(quote: unknown): string | null {
  if (!isRecord(quote)) return null;
  const { rich_texts: richTexts, text, is_manual: isManual } = quote;
  if (Array.isArray(richTexts) && richTexts.length > 0) {
    const joined = richTexts
      .map(richTextPlain)
      .map((part) => part.trim())
      .filter(Boolean)
      .join('\n');
    if (joined) return joined;
  }
  return isManual === true && typeof text === 'string' && text.trim() ? text.trim() : null;
}

export function extractReplyContext(input: unknown): ReplyContext | null {
  const raw = readRawMessage(input);
  if (!raw.reply_to_message) return null;
  const reply = raw.reply_to_message;
  const chatId = reply.chat?.id ?? raw.chat?.id;
  const selected = selectedQuote(raw.quote);
  return {
    id: telegramMessagePlatformId(chatId, reply.message_id),
    text: selected ? `引用了这条消息里的一段：\n「${selected}」` : reply.text || reply.caption || '',
    sender: reply.from?.first_name || reply.from?.username || reply.sender_chat?.title || 'Unknown',
  };
}

export function telegramCommandContext(input: unknown): CommandContext | null {
  const raw = readRawMessage(input);
  const chatId = raw.chat?.id;
  if (chatId == null) return null;
  const threadId =
    typeof raw.message_thread_id === 'number' ? `telegram:${chatId}:${raw.message_thread_id}` : `telegram:${chatId}`;
  const messageId = telegramMessagePlatformId(chatId, raw.message_id) ?? `${String(chatId)}:command`;
  const dateSent = raw.date !== undefined ? new Date(raw.date * 1000) : new Date();
  const sourceText = raw.text ?? raw.caption;
  return { channelId: `telegram:${chatId}`, threadId, messageId, dateSent, sourceText };
}

export { classifyTelegramDeliveryError };

const TELEGRAM_EDIT_NOT_MODIFIED = 'Bad Request: message is not modified';
const TELEGRAM_EDIT_NOT_MODIFIED_DETAIL =
  'Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message';

function isTelegramEditNotModified(status: number, json: unknown): boolean {
  if (status !== 400) return false;
  const response = decodeTelegramErrorReply(json);
  if (!response) return false;
  return (
    response.error_code === 400 &&
    (response.description === TELEGRAM_EDIT_NOT_MODIFIED || response.description === TELEGRAM_EDIT_NOT_MODIFIED_DETAIL)
  );
}

export async function sendTelegramMessageWithKeyboard(
  token: string,
  args: {
    chat_id: string;
    message_thread_id?: number;
    text: string;
    reply_markup?: unknown;
    parse_mode?: 'Markdown' | 'MarkdownV2';
    plain_text?: string;
    disable_notification?: boolean;
  },
  receiptController?: PlatformCallReceiptController,
): Promise<{ id: string }> {
  class TelegramMessageRejection extends Error {
    constructor(
      readonly status: number,
      readonly body: string,
      readonly retryAfterMs: number | null,
    ) {
      super(`Telegram sendMessage rejected with ${status}`);
      this.name = 'TelegramMessageRejection';
    }
  }

  const post = async (useMarkdown: boolean): Promise<string> => {
    const payload = withLinkPreviewChoice('sendMessage', {
      chat_id: args.chat_id,
      message_thread_id: args.message_thread_id,
      text: useMarkdown ? args.text : (args.plain_text ?? args.text),
      reply_markup: args.reply_markup,
      disable_notification: args.disable_notification,
      ...(useMarkdown ? { parse_mode: args.parse_mode ?? 'Markdown' } : {}),
    });
    const id = await sendPlatformCallWithReceipt(
      receiptController,
      { kind: 'telegram.sendMessage', content: JSON.stringify(payload) },
      async () => {
        const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          throw new TelegramMessageRejection(res.status, body, parseTelegramRetryAfterMs(res, body));
        }
        const sentId = decodeSentMessageId(await res.json());
        if (sentId === null) {
          throw new TelegramMessageRejection(res.status, 'Telegram sendMessage returned not-ok', null);
        }
        return sentId;
      },
    );
    if (!id) throw new Error('Telegram sendMessage succeeded without a platform message id');
    return id;
  };

  try {
    return { id: await post(true) };
  } catch (err) {
    if (err instanceof TelegramMessageRejection && err.status >= 400 && err.status < 500 && err.status !== 429) {
      log.warn('Telegram keyboard send rejected; retrying without parse_mode', {
        status: err.status,
        body: err.body.trim().slice(0, 200),
      });
      try {
        return { id: await post(false) };
      } catch (fallbackErr) {
        if (fallbackErr instanceof TelegramMessageRejection) {
          const suffix = fallbackErr.body.trim() ? `: ${fallbackErr.body.trim().slice(0, 500)}` : '';
          const message = `Telegram sendMessage with keyboard failed: ${fallbackErr.status}${suffix}`;
          if (classifyTelegramDeliveryError(fallbackErr.status, fallbackErr.body)) {
            throw new DeadTargetDeliveryError(message, {
              reason: 'telegram-dead-target',
              throwSite: 'src/core/channels/telegram.ts:sendTelegramMessageWithKeyboard',
              errorClass: 'DeadTargetError',
            });
          }
          throw new RetryAfterDeliveryError(message, fallbackErr.retryAfterMs, { cause: fallbackErr });
        }
        throw fallbackErr;
      }
    }
    if (err instanceof TelegramMessageRejection) {
      const suffix = err.body.trim() ? `: ${err.body.trim().slice(0, 500)}` : '';
      const message = `Telegram sendMessage with keyboard failed: ${err.status}${suffix}`;
      if (classifyTelegramDeliveryError(err.status, err.body)) {
        throw new DeadTargetDeliveryError(message, {
          reason: 'telegram-dead-target',
          throwSite: 'src/core/channels/telegram.ts:sendTelegramMessageWithKeyboard',
          errorClass: 'DeadTargetError',
        });
      }
      throw new RetryAfterDeliveryError(message, err.retryAfterMs, { cause: err });
    }
    throw err;
  }
}

export type RichSendResult =
  | { ok: true; id: string }
  | {
      ok: false;
      reason: string;
      dead?: true;
    };

export type RichEditResult = { ok: true } | { ok: false; reason: string; dead?: true };

export function decodeTelegramMessageId(platformMessageId: string): number | null {
  const raw = platformMessageId.slice(platformMessageId.lastIndexOf(':') + 1);
  const messageId = Number(raw);
  return Number.isInteger(messageId) && messageId > 0 ? messageId : null;
}

export function richTextCandidate(message: { kind: string; content?: unknown; files?: unknown[] }): string | null {
  if (message.kind !== 'chat') return null;
  if (message.files && message.files.length > 0) return null;
  const content = contentRecord(message.content);
  if (!content) return null;
  if (content.operation || isQuestionCard(content)) return null;
  const raw =
    typeof content.markdown === 'string' ? content.markdown : typeof content.text === 'string' ? content.text : null;
  if (!raw || raw.trim().length === 0) return null;
  return raw;
}

export function telegramDisplayCardAsText<M extends { kind: string; content?: unknown }>(message: M): M {
  const content = contentRecord(message.content);
  if (!content || content.type !== 'card' || typeof content.card !== 'object' || content.card === null) {
    return message;
  }
  const fallbackText = typeof content.fallbackText === 'string' ? content.fallbackText : '';
  if (!fallbackText.trim()) {
    throw new PermanentDeliveryError('Telegram cannot show a display card that has no fallback text', {
      reason: 'display-card-without-fallback',
      throwSite: 'src/core/channels/telegram.ts:telegramDisplayCardAsText',
      errorClass: 'PayloadError',
    });
  }
  return { ...message, kind: 'chat', content: { text: fallbackText } };
}

function compactTablesRequested(message: { content?: unknown }): boolean {
  const content = message.content;
  return isRecord(content) && content.compact_tables === true;
}

export function withPlainRichBlocks<T extends { content?: unknown }>(message: T): T {
  const content = message.content;
  if (!isRecord(content) || Array.isArray(content)) return message;
  const record = content;
  let changed = false;
  const next: Record<string, unknown> = { ...record };
  for (const key of ['text', 'markdown']) {
    const value = record[key];
    if (typeof value !== 'string') continue;
    const plain = degradeTelegramRichBlocks(value);
    if (plain !== value) {
      next[key] = plain;
      changed = true;
    }
  }
  return changed ? { ...message, content: next } : message;
}

export interface TelegramDirectSend {
  readonly blocks?: readonly unknown[];
}

export function telegramDirectSend(content: Readonly<Record<string, unknown>>): TelegramDirectSend | null {
  const direct = content.telegram_direct;
  if (!isRecord(direct) || Array.isArray(direct)) return null;
  return Array.isArray(direct.blocks) ? { blocks: direct.blocks } : {};
}

export function selectTelegramOutboundPath(message: {
  kind: string;
  content?: unknown;
}): 'voice' | 'keyboard' | 'rich-or-legacy' {
  if (message.kind === 'telegram_voice') return 'voice';
  const content = contentRecord(message.content);
  if (
    message.kind === 'chat' &&
    content &&
    typeof content.text === 'string' &&
    (content.inline_keyboard || telegramDirectSend(content))
  ) {
    return 'keyboard';
  }
  return 'rich-or-legacy';
}

async function sendTelegramRichMessageUnreceipted(
  token: string,
  args: { chat_id: string; message_thread_id?: number; reply_markup?: unknown; disable_notification?: boolean } & (
    | { markdown: string; html?: never; blocks?: never }
    | { html: string; markdown?: never; blocks?: never }
    | { blocks: unknown[]; markdown?: never; html?: never }
  ),
): Promise<RichSendResult> {
  const richMessage =
    typeof args.markdown === 'string'
      ? { markdown: args.markdown }
      : typeof args.html === 'string'
        ? { html: args.html }
        : { blocks: args.blocks };
  const res = await fetch(`https://api.telegram.org/bot${token}/sendRichMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(
      withLinkPreviewChoice('sendRichMessage', {
        chat_id: args.chat_id,
        message_thread_id: args.message_thread_id,
        rich_message: richMessage,
        reply_markup: args.reply_markup,
        disable_notification: args.disable_notification,
      }),
    ),
  });
  return classifyTelegramRichSendResponse(res);
}

async function classifyTelegramRichSendResponse(res: Response): Promise<RichSendResult> {
  if (res.status === 429 || res.status >= 500) {
    const body = await res.text().catch(() => '');
    throw new RetryAfterDeliveryError(
      `Telegram sendRichMessage transient ${res.status}: ${body.trim().slice(0, 300)}`,
      parseTelegramRetryAfterMs(res, body),
    );
  }

  let json: unknown;
  try {
    json = await res.json();
  } catch {
    return { ok: false, reason: `unparseable response body (status ${res.status})` };
  }
  const reply = decodeTelegramErrorReply(json);
  if (!reply) return { ok: false, reason: `unparseable response body (status ${res.status})` };

  const sentId = res.ok ? decodeSentMessageId(json) : null;
  if (sentId !== null) return { ok: true, id: sentId };

  const reason = reply.description ?? `status ${res.status}`;
  return classifyTelegramDeliveryError(res.status, reason) ? { ok: false, reason, dead: true } : { ok: false, reason };
}

async function sendTelegramRichMediaMessageUnreceipted(
  token: string,
  args: { chat_id: string; message_thread_id?: number; reply_markup?: unknown; plan: TelegramRichMediaPlan },
): Promise<RichSendResult> {
  const res = await fetch(`https://api.telegram.org/bot${token}/sendRichMessage`, {
    method: 'POST',
    body: buildTelegramRichMediaForm(args),
  });
  return classifyTelegramRichSendResponse(res);
}

type TelegramAtomicRejection = { ok: false; reason: string; dead?: true };

class TelegramAtomicResultError extends Error {
  constructor(readonly result: TelegramAtomicRejection) {
    super('Telegram atomically rejected the platform call');
    this.name = 'TelegramAtomicResultError';
  }
}

export async function sendTelegramRichMessage(
  token: string,
  args: { chat_id: string; message_thread_id?: number; reply_markup?: unknown; disable_notification?: boolean } & (
    | { markdown: string; html?: never; blocks?: never }
    | { html: string; markdown?: never; blocks?: never }
    | { blocks: unknown[]; markdown?: never; html?: never }
  ),
  receiptController?: PlatformCallReceiptController,
): Promise<RichSendResult> {
  try {
    const id = await sendPlatformCallWithReceipt(
      receiptController,
      { kind: 'telegram.sendRichMessage', content: JSON.stringify(args) },
      async () => {
        const result = await sendTelegramRichMessageUnreceipted(token, args);
        if (!result.ok) throw new TelegramAtomicResultError(result);
        return result.id;
      },
    );
    if (!id) throw new Error('Telegram sendRichMessage succeeded without a platform message id');
    return { ok: true, id };
  } catch (err) {
    if (err instanceof TelegramAtomicResultError) return err.result;
    throw err;
  }
}

export async function sendTelegramRichMediaMessage(
  token: string,
  args: { chat_id: string; message_thread_id?: number; reply_markup?: unknown; plan: TelegramRichMediaPlan },
  receiptController?: PlatformCallReceiptController,
): Promise<RichSendResult> {
  try {
    const id = await sendPlatformCallWithReceipt(
      receiptController,
      {
        kind: 'telegram.sendRichMessage',
        content: JSON.stringify({
          chat_id: args.chat_id,
          message_thread_id: args.message_thread_id,
          reply_markup: args.reply_markup,
          markdown: args.plan.markdown,
          media: args.plan.items.map((item) => ({ id: item.id, type: item.type, filename: item.file.filename })),
        }),
        files: args.plan.items.map((item) => ({
          filename: item.file.filename,
          data: item.file.data,
          mimeType: item.mimeType,
        })),
      },
      async () => {
        const result = await sendTelegramRichMediaMessageUnreceipted(token, args);
        if (!result.ok) throw new TelegramAtomicResultError(result);
        return result.id;
      },
    );
    if (!id) throw new Error('Telegram sendRichMessage succeeded without a platform message id');
    return { ok: true, id };
  } catch (err) {
    if (err instanceof TelegramAtomicResultError) return err.result;
    throw err;
  }
}

async function editTelegramRichMessageUnreceipted(
  token: string,
  args: { chat_id: string; message_id: number; reply_markup?: unknown } & (
    { markdown: string; html?: never } | { html: string; markdown?: never }
  ),
): Promise<RichEditResult> {
  const richMessage = typeof args.markdown === 'string' ? { markdown: args.markdown } : { html: args.html };
  const res = await fetch(`https://api.telegram.org/bot${token}/editMessageText`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(
      withLinkPreviewChoice('editMessageText', {
        chat_id: args.chat_id,
        message_id: args.message_id,
        rich_message: richMessage,
        reply_markup: args.reply_markup,
      }),
    ),
  });
  if (res.status === 429 || res.status >= 500) {
    const body = await res.text().catch(() => '');
    throw new RetryAfterDeliveryError(
      `Telegram rich edit transient ${res.status}: ${body.trim().slice(0, 300)}`,
      parseTelegramRetryAfterMs(res, body),
    );
  }
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    return { ok: false, reason: `unparseable response body (status ${res.status})` };
  }
  const reply = decodeTelegramErrorReply(json);
  if (!reply) return { ok: false, reason: `unparseable response body (status ${res.status})` };
  if ((res.ok && isTelegramOkReply(json)) || isTelegramEditNotModified(res.status, json)) return { ok: true };
  const reason = reply.description ?? `status ${res.status}`;
  return classifyTelegramDeliveryError(res.status, reason) ? { ok: false, reason, dead: true } : { ok: false, reason };
}

export async function editTelegramRichMessage(
  token: string,
  args: { chat_id: string; message_id: number; reply_markup?: unknown } & (
    { markdown: string; html?: never } | { html: string; markdown?: never }
  ),
  receiptController?: PlatformCallReceiptController,
): Promise<RichEditResult> {
  try {
    await sendPlatformCallWithReceipt(
      receiptController,
      { kind: 'telegram.editMessageText', content: JSON.stringify(args) },
      async () => {
        const result = await editTelegramRichMessageUnreceipted(token, args);
        if (!result.ok) throw new TelegramAtomicResultError(result);
        return undefined;
      },
    );
    return { ok: true };
  } catch (err) {
    if (err instanceof TelegramAtomicResultError) return err.result;
    throw err;
  }
}

export interface TelegramReadingText {
  html: string;
  markdownV2: string;
  text: string;
}
export function telegramReadingText(content: Record<string, unknown> | undefined): TelegramReadingText | null {
  if (
    typeof content?.reading_rich_html !== 'string' ||
    typeof content.reading_markdown_v2 !== 'string' ||
    typeof content.text !== 'string'
  )
    return null;
  return { html: content.reading_rich_html, markdownV2: content.reading_markdown_v2, text: content.text };
}
export async function sendTelegramReadingMessage(
  token: string,
  args: TelegramReadingText & {
    chat_id: string;
    message_thread_id?: number;
    reply_markup?: unknown;
    disable_notification?: boolean;
  },
  richTextEnabled: boolean,
  receiptController?: PlatformCallReceiptController,
): Promise<string> {
  if (richTextEnabled) {
    const rich = await sendTelegramRichMessage(
      token,
      {
        chat_id: args.chat_id,
        message_thread_id: args.message_thread_id,
        html: args.html,
        reply_markup: args.reply_markup,
        disable_notification: args.disable_notification,
      },
      receiptController,
    );
    if (rich.ok) return rich.id;
    if (rich.dead)
      throw new DeadTargetDeliveryError(`Telegram reading message rejected (dead target): ${rich.reason}`, {
        reason: 'telegram-dead-target',
        throwSite: 'src/core/channels/telegram.ts:sendTelegramReadingMessage',
        errorClass: 'DeadTargetError',
      });
    log.warn('telegram reading rich HTML rejected; sending MarkdownV2', { chatId: args.chat_id, reason: rich.reason });
  }
  const sent = await sendTelegramMessageWithKeyboard(
    token,
    {
      chat_id: args.chat_id,
      message_thread_id: args.message_thread_id,
      text: args.markdownV2,
      reply_markup: args.reply_markup,
      parse_mode: 'MarkdownV2',
      plain_text: args.text,
      disable_notification: args.disable_notification,
    },
    receiptController,
  );
  return sent.id;
}
export async function editTelegramReadingMessage(
  token: string,
  args: TelegramReadingText & { chat_id: string | number; message_id: number; reply_markup?: unknown },
  richTextEnabled: boolean,
  receiptController?: PlatformCallReceiptController,
): Promise<void> {
  const target = { chat_id: args.chat_id, message_id: args.message_id, reply_markup: args.reply_markup };
  if (richTextEnabled) {
    const rich = await editTelegramRichMessage(
      token,
      { ...target, chat_id: String(args.chat_id), html: args.html },
      receiptController,
    );
    if (rich.ok) return;
    if (rich.dead)
      throw new DeadTargetDeliveryError(`Telegram reading edit rejected (dead target): ${rich.reason}`, {
        reason: 'telegram-dead-target',
        throwSite: 'src/core/channels/telegram.ts:editTelegramReadingMessage',
        errorClass: 'DeadTargetError',
      });
    log.warn('telegram reading rich HTML edit rejected; editing with MarkdownV2', {
      chatId: args.chat_id,
      reason: rich.reason,
    });
  }
  try {
    await postTelegramBotApi(token, 'editMessageText', { ...target, text: args.markdownV2, parse_mode: 'MarkdownV2' });
    return;
  } catch (err) {
    if (!(err instanceof Error && err.message === 'Telegram editMessageText failed: 400')) throw err;
    log.warn('telegram reading MarkdownV2 edit rejected; editing as plain text', { chatId: args.chat_id });
  }
  await postTelegramBotApi(token, 'editMessageText', { ...target, text: args.text });
}

export async function routeTelegramRichEditOrLegacy(args: {
  message: { kind: string; content?: unknown; files?: unknown[] };
  threadId: string | null;
  platformId: string;
  richTextEnabled: boolean;
  richEdit: (
    a: { chat_id: string; message_id: number } & (
      { markdown: string; html?: never } | { html: string; markdown?: never }
    ),
  ) => Promise<RichEditResult>;
  legacyEdit: () => Promise<string | undefined>;
}): Promise<string | undefined> {
  const content = contentRecord(args.message.content);
  const source =
    typeof content?.markdown === 'string' ? content.markdown : typeof content?.text === 'string' ? content.text : null;
  const targetId = typeof content?.messageId === 'string' ? decodeTelegramMessageId(content.messageId) : null;
  if (
    !args.richTextEnabled ||
    args.message.kind !== 'chat' ||
    content?.operation !== 'edit' ||
    args.message.files?.length ||
    !source ||
    !source.trim() ||
    targetId === null
  ) {
    return args.legacyEdit();
  }

  const compiled = compileTelegramRichMarkdown(source, { compactTables: compactTablesRequested(args.message) });
  if (compiled.codepoints > TELEGRAM_RICH_MAX_CODEPOINTS) return args.legacyEdit();
  const decoded = decodeTelegramThreadId(args.threadId ?? args.platformId);
  const edit = await args.richEdit({ chat_id: decoded.chatId, message_id: targetId, markdown: compiled.markdown });
  if (edit.ok) {
    log.info('telegram rich message edited', {
      chatId: decoded.chatId,
      messageId: targetId,
      codepoints: compiled.codepoints,
      richPath: 'edit-sent',
    });
    return undefined;
  }
  if (edit.dead) {
    throw new DeadTargetDeliveryError(`Telegram rich edit rejected (dead target): ${edit.reason}`, {
      reason: 'telegram-dead-target',
      throwSite: 'src/core/channels/telegram.ts:routeTelegramRichEditOrLegacy',
      errorClass: 'DeadTargetError',
    });
  }

  let fallbackReason = edit.reason;
  let fallbackHtml = compiled.fallbackHtml;
  let plainRetry = compiled.plainMarkdown;
  if (
    isTelegramRichMediaRejection(edit.reason) &&
    compiled.mediaFallbackMarkdown !== null &&
    compiled.mediaFallbackCodepoints !== null &&
    compiled.mediaFallbackCodepoints <= TELEGRAM_RICH_MAX_CODEPOINTS
  ) {
    const mediaFallback = await args.richEdit({
      chat_id: decoded.chatId,
      message_id: targetId,
      markdown: compiled.mediaFallbackMarkdown,
    });
    if (mediaFallback.ok) {
      log.warn('telegram rich edit media unavailable; edited with media links', {
        chatId: decoded.chatId,
        messageId: targetId,
        reason: edit.reason,
        richPath: 'edit-media-links',
      });
      return undefined;
    }
    if (mediaFallback.dead) {
      throw new DeadTargetDeliveryError(
        `Telegram rich edit media-link retry rejected (dead target): ${mediaFallback.reason}`,
        {
          reason: 'telegram-dead-target',
          throwSite: 'src/core/channels/telegram.ts:routeTelegramRichEditOrLegacy',
          errorClass: 'DeadTargetError',
        },
      );
    }
    fallbackReason = mediaFallback.reason;
    fallbackHtml = compiled.mediaFallbackHtml!;
    plainRetry = compiled.mediaFallbackPlainMarkdown;
  }

  if (plainRetry !== null && isTelegramRichFormattingRejection(fallbackReason)) {
    const plain = await args.richEdit({ chat_id: decoded.chatId, message_id: targetId, markdown: plainRetry });
    if (plain.ok) {
      log.warn('telegram rich edit blocks rejected; edited without collapsible blocks', {
        chatId: decoded.chatId,
        messageId: targetId,
        reason: fallbackReason,
        richPath: 'edit-plain-blocks',
      });
      return undefined;
    }
    if (plain.dead) {
      throw new DeadTargetDeliveryError(
        `Telegram rich edit plain-block retry rejected (dead target): ${plain.reason}`,
        {
          reason: 'telegram-dead-target',
          throwSite: 'src/core/channels/telegram.ts:routeTelegramRichEditOrLegacy',
          errorClass: 'DeadTargetError',
        },
      );
    }
    fallbackReason = plain.reason;
  }

  if (isTelegramRichFormattingRejection(fallbackReason)) {
    const degraded = await args.richEdit({
      chat_id: decoded.chatId,
      message_id: targetId,
      html: fallbackHtml,
    });
    if (degraded.ok) {
      log.warn('telegram rich edit markdown rejected; edited with escaped rich HTML', {
        chatId: decoded.chatId,
        messageId: targetId,
        reason: fallbackReason,
        richPath: 'edit-degraded-html',
      });
      return undefined;
    }
    if (degraded.dead) {
      throw new DeadTargetDeliveryError(`Telegram rich edit HTML retry rejected (dead target): ${degraded.reason}`, {
        reason: 'telegram-dead-target',
        throwSite: 'src/core/channels/telegram.ts:routeTelegramRichEditOrLegacy',
        errorClass: 'DeadTargetError',
      });
    }
  }
  log.warn('telegram rich edit rejected; falling back to legacy edit', {
    chatId: decoded.chatId,
    messageId: targetId,
    reason: fallbackReason,
    richPath: 'edit-fallback',
  });
  return args.legacyEdit();
}

export async function routeTelegramRichOrLegacy(args: {
  message: { kind: string; content?: unknown; files?: unknown[] };
  threadId: string | null;
  platformId: string;
  richTextEnabled: boolean;
  replyMarkup?: unknown;
  richSend: (
    a: { chat_id: string; message_thread_id?: number; reply_markup?: unknown } & (
      { markdown: string; html?: never } | { html: string; markdown?: never }
    ),
  ) => Promise<RichSendResult>;
  legacyDeliver: () => Promise<string | undefined>;
}): Promise<string | undefined> {
  const richText = args.richTextEnabled ? richTextCandidate(args.message) : null;
  if (richText) {
    const tid = args.threadId ?? args.platformId;
    const decoded = decodeTelegramThreadId(tid);
    const compiled = compileTelegramRichMarkdown(richText, { compactTables: compactTablesRequested(args.message) });
    const codepoints = compiled.codepoints;
    if (codepoints <= TELEGRAM_RICH_MAX_CODEPOINTS) {
      const rich = await args.richSend({
        chat_id: decoded.chatId,
        message_thread_id: decoded.messageThreadId,
        markdown: compiled.markdown,
        reply_markup: args.replyMarkup,
      });
      if (rich.ok) {
        log.info('telegram rich message sent', {
          chatId: decoded.chatId,
          messageThreadId: decoded.messageThreadId,
          codepoints,
          richPath: 'sent',
        });
        return rich.id;
      }
      if (rich.dead) {
        throw new DeadTargetDeliveryError(`Telegram rich send rejected (dead target): ${rich.reason}`, {
          reason: 'telegram-dead-target',
          throwSite: 'src/core/channels/telegram.ts:routeTelegramRichOrLegacy',
          errorClass: 'DeadTargetError',
        });
      }

      let fallbackReason = rich.reason;
      let fallbackHtml = compiled.fallbackHtml;
      let plainRetry = compiled.plainMarkdown;
      if (
        isTelegramRichMediaRejection(rich.reason) &&
        compiled.mediaFallbackMarkdown !== null &&
        compiled.mediaFallbackCodepoints !== null &&
        compiled.mediaFallbackCodepoints <= TELEGRAM_RICH_MAX_CODEPOINTS
      ) {
        const mediaFallback = await args.richSend({
          chat_id: decoded.chatId,
          message_thread_id: decoded.messageThreadId,
          markdown: compiled.mediaFallbackMarkdown,
          reply_markup: args.replyMarkup,
        });
        if (mediaFallback.ok) {
          log.warn('telegram rich media unavailable; sent with media links', {
            chatId: decoded.chatId,
            messageThreadId: decoded.messageThreadId,
            codepoints: compiled.mediaFallbackCodepoints,
            reason: rich.reason,
            richPath: 'media-links',
          });
          return mediaFallback.id;
        }
        if (mediaFallback.dead) {
          throw new DeadTargetDeliveryError(
            `Telegram rich media-link retry rejected (dead target): ${mediaFallback.reason}`,
            {
              reason: 'telegram-dead-target',
              throwSite: 'src/core/channels/telegram.ts:routeTelegramRichOrLegacy',
              errorClass: 'DeadTargetError',
            },
          );
        }
        fallbackReason = mediaFallback.reason;
        fallbackHtml = compiled.mediaFallbackHtml!;
        plainRetry = compiled.mediaFallbackPlainMarkdown;
      }

      if (plainRetry !== null && isTelegramRichFormattingRejection(fallbackReason)) {
        const plain = await args.richSend({
          chat_id: decoded.chatId,
          message_thread_id: decoded.messageThreadId,
          markdown: plainRetry,
          reply_markup: args.replyMarkup,
        });
        if (plain.ok) {
          log.warn('telegram rich blocks rejected; sent without collapsible blocks', {
            chatId: decoded.chatId,
            messageThreadId: decoded.messageThreadId,
            reason: fallbackReason,
            richPath: 'plain-blocks',
          });
          return plain.id;
        }
        if (plain.dead) {
          throw new DeadTargetDeliveryError(`Telegram rich plain-block retry rejected (dead target): ${plain.reason}`, {
            reason: 'telegram-dead-target',
            throwSite: 'src/core/channels/telegram.ts:routeTelegramRichOrLegacy',
            errorClass: 'DeadTargetError',
          });
        }
        fallbackReason = plain.reason;
      }

      if (isTelegramRichFormattingRejection(fallbackReason)) {
        const degraded = await args.richSend({
          chat_id: decoded.chatId,
          message_thread_id: decoded.messageThreadId,
          html: fallbackHtml,
          reply_markup: args.replyMarkup,
        });
        if (degraded.ok) {
          log.warn('telegram rich markdown rejected; sent escaped rich HTML', {
            chatId: decoded.chatId,
            messageThreadId: decoded.messageThreadId,
            codepoints,
            reason: fallbackReason,
            richPath: 'degraded-html',
          });
          return degraded.id;
        }
        if (degraded.dead) {
          throw new DeadTargetDeliveryError(`Telegram rich HTML retry rejected (dead target): ${degraded.reason}`, {
            reason: 'telegram-dead-target',
            throwSite: 'src/core/channels/telegram.ts:routeTelegramRichOrLegacy',
            errorClass: 'DeadTargetError',
          });
        }
      }
      log.warn('telegram rich send rejected; falling back to legacy', {
        chatId: decoded.chatId,
        reason: fallbackReason,
        richPath: 'fallback',
      });
    } else {
      log.info('telegram rich skipped (over length); using legacy path', {
        chatId: decoded.chatId,
        codepoints,
        richPath: 'skipped',
      });
    }
  }
  return args.legacyDeliver();
}

export async function routeTelegramRichMediaOrFiles(args: {
  message: { kind: string; content?: unknown; files?: OutboundFile[] };
  threadId: string | null;
  platformId: string;
  richTextEnabled: boolean;
  replyMarkup?: unknown;
  richMediaSend: (a: {
    chat_id: string;
    message_thread_id?: number;
    reply_markup?: unknown;
    plan: TelegramRichMediaPlan;
  }) => Promise<RichSendResult>;
  filesDeliver: () => Promise<string | undefined>;
}): Promise<string | undefined> {
  const body = args.richTextEnabled ? richMediaCandidate(args.message) : null;
  if (body === null) return args.filesDeliver();
  const decoded = decodeTelegramThreadId(args.threadId ?? args.platformId);
  const compiled = compileTelegramRichMarkdown(body, { compactTables: compactTablesRequested(args.message) });
  const plan = planTelegramRichMedia(args.message.files ?? [], compiled.markdown);
  if (!plan) {
    log.info('telegram rich files skipped; using per-file path', {
      chatId: decoded.chatId,
      fileCount: args.message.files?.length ?? 0,
      richPath: 'skipped',
    });
    return args.filesDeliver();
  }
  const rich = await args.richMediaSend({
    chat_id: decoded.chatId,
    message_thread_id: decoded.messageThreadId,
    reply_markup: args.replyMarkup,
    plan,
  });
  if (rich.ok) {
    log.info('telegram rich message with files sent', {
      chatId: decoded.chatId,
      messageThreadId: decoded.messageThreadId,
      fileCount: plan.items.length,
      codepoints: plan.codepoints,
      richPath: 'files-sent',
    });
    return rich.id;
  }
  if (rich.dead) {
    throw new DeadTargetDeliveryError(`Telegram rich send with files rejected (dead target): ${rich.reason}`, {
      reason: 'telegram-dead-target',
      throwSite: 'src/core/channels/telegram.ts:routeTelegramRichMediaOrFiles',
      errorClass: 'DeadTargetError',
    });
  }
  log.warn('telegram rich send with files rejected; falling back to per-file path', {
    chatId: decoded.chatId,
    fileCount: plan.items.length,
    reason: rich.reason,
    richPath: 'files-fallback',
  });
  return args.filesDeliver();
}

export async function routeTelegramExplicitBlocksOrLegacy(args: {
  blocks: unknown[] | null;
  threadId: string | null;
  platformId: string;
  richTextEnabled: boolean;
  replyMarkup?: unknown;
  richSend: (a: {
    chat_id: string;
    message_thread_id?: number;
    reply_markup?: unknown;
    blocks: unknown[];
  }) => Promise<RichSendResult>;
  legacyDeliver: () => Promise<string | undefined>;
}): Promise<string | undefined> {
  const decoded = decodeTelegramThreadId(args.threadId ?? args.platformId);
  if (!args.richTextEnabled || !args.blocks || args.blocks.length === 0) {
    log.info('telegram digest blocks unavailable; using legacy path', {
      chatId: decoded.chatId,
      reason: args.richTextEnabled ? 'no-blocks' : 'rich-disabled',
      richPath: 'digest-legacy',
    });
    return args.legacyDeliver();
  }

  const rich = await args.richSend({
    chat_id: decoded.chatId,
    message_thread_id: decoded.messageThreadId,
    blocks: args.blocks,
    reply_markup: args.replyMarkup,
  });
  if (rich.ok) {
    log.info('telegram digest rich blocks sent', {
      chatId: decoded.chatId,
      messageThreadId: decoded.messageThreadId,
      blockCount: args.blocks.length,
      richPath: 'digest-blocks',
    });
    return rich.id;
  }
  if (rich.dead) {
    throw new DeadTargetDeliveryError(`Telegram digest blocks rejected (dead target): ${rich.reason}`, {
      reason: 'telegram-dead-target',
      throwSite: 'src/core/channels/telegram.ts:routeTelegramExplicitBlocksOrLegacy',
      errorClass: 'DeadTargetError',
    });
  }

  log.warn('telegram digest blocks rejected; using legacy path', {
    chatId: decoded.chatId,
    reason: rich.reason,
    richPath: 'digest-fallback',
  });
  return args.legacyDeliver();
}

function progressChat(id: string): { chatId: string; messageThreadId?: number } | null {
  return /^telegram:-?\d+(:\d+)?$/.test(id) ? decodeTelegramThreadId(id) : null;
}

export function decodeTelegramThreadId(threadId: string): { chatId: string; messageThreadId?: number } {
  const parts = threadId.split(':');
  if (parts.length < 2) {
    throw new Error(`unexpected telegram thread id shape: ${threadId}`);
  }
  const chatId = parts[1];
  const messageThreadId = parts.length >= 3 ? Number(parts[2]) : undefined;
  return {
    chatId,
    messageThreadId:
      typeof messageThreadId === 'number' && Number.isFinite(messageThreadId) ? messageThreadId : undefined,
  };
}

async function postTelegramBotApi(token: string, method: string, body: unknown): Promise<unknown> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(withLinkPreviewChoice(method, body)),
  });
  if (!res.ok) {
    const responseBody = await res.text().catch(() => '');
    let responseJson: unknown;
    try {
      responseJson = JSON.parse(responseBody);
    } catch {
      responseJson = null;
    }
    if (method === 'editMessageText' && isTelegramEditNotModified(res.status, responseJson)) return true;
    if (res.status === 429 || res.status >= 500) {
      throw new RetryAfterDeliveryError(
        `Telegram ${method} transient ${res.status}: ${responseBody.trim().slice(0, 300)}`,
        parseTelegramRetryAfterMs(res, responseBody),
      );
    }
    throw new Error(`Telegram ${method} failed: ${res.status}`);
  }
  return res.json();
}

function makeEditMessageReplyMarkup(token: string): (args: EditMessageReplyMarkupArgs) => Promise<unknown> {
  return (args: EditMessageReplyMarkupArgs) =>
    postTelegramBotApi(token, 'editMessageReplyMarkup', {
      chat_id: args.chat_id,
      message_id: args.message_id,
      reply_markup: args.reply_markup,
    });
}

function makeEditMessageText(token: string, richTextEnabled: boolean): (args: EditMessageTextArgs) => Promise<unknown> {
  return (args: EditMessageTextArgs) => {
    if (args.rich_html !== undefined && args.markdown_v2 !== undefined)
      return editTelegramReadingMessage(
        token,
        {
          chat_id: args.chat_id,
          message_id: args.message_id,
          reply_markup: args.reply_markup,
          html: args.rich_html,
          markdownV2: args.markdown_v2,
          text: args.text,
        },
        richTextEnabled,
      );
    const edited = sanitizeTelegramLegacyMarkdownWithSafety(args.text);
    return postTelegramBotApi(token, 'editMessageText', {
      chat_id: args.chat_id,
      message_id: args.message_id,
      text: edited.text,
      reply_markup: args.reply_markup,
      ...(edited.markdownSafe ? { parse_mode: 'Markdown' } : {}),
    });
  };
}

function makeAnswerCallbackQuery(token: string): (args: AnswerCallbackQueryArgs) => Promise<unknown> {
  return (args: AnswerCallbackQueryArgs) =>
    postTelegramBotApi(token, 'answerCallbackQuery', {
      callback_query_id: args.callback_query_id,
      text: args.text,
      show_alert: args.show_alert ?? false,
    });
}

const webhookInfoReply = z.looseObject({
  ok: z.boolean(),
  result: lenient(z.looseObject({ allowed_updates: lenient(z.array(z.string())), url: lenient(z.string()) })),
});

async function verifyCallbackQueryAllowed(token: string): Promise<void> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`);
    if (!res.ok) {
      log.warn('Telegram getWebhookInfo non-OK at startup verify', { status: res.status });
      return;
    }
    const decoded = webhookInfoReply.safeParse(await res.json());
    if (!decoded.success) {
      log.warn('Telegram getWebhookInfo reply unreadable at startup verify');
      return;
    }
    const json = decoded.data;
    if (!json.ok || !json.result) return;
    const allowed = json.result.allowed_updates;
    if (allowed && allowed.length > 0 && !allowed.includes('callback_query')) {
      log.warn(
        'Telegram persisted allowed_updates is missing callback_query — inline buttons (feedback, question cards) will appear dead until polling re-asserts the full list',
        { persisted: allowed, webhookUrl: json.result.url ?? null },
      );
    }
  } catch (err) {
    log.warn('Telegram allowed_updates verify failed', { err });
  }
}

export function coerceTelegramCallback(raw: unknown): TelegramCallbackQuery | null {
  const decoded = callbackQuery.safeParse(raw);
  if (!decoded.success) return null;
  const { id, data, from, message } = decoded.data;
  return {
    id,
    data,
    from: { id: from.id, username: from.username },
    message: {
      message_id: message.message_id,
      message_thread_id: message.message_thread_id,
      chat: {
        id: message.chat.id,
        type: message.chat.type,
      },
      reply_markup: message.reply_markup,
    },
  };
}

const inlineKeyboard = z
  .looseObject({
    inline_keyboard: z.array(
      z.array(z.looseObject({ text: z.unknown().optional(), callback_data: z.unknown().optional() })),
    ),
  })
  .transform(({ inline_keyboard: rows }) => ({
    inline_keyboard: rows.map((row) =>
      row.flatMap((button) =>
        typeof button.text === 'string' && typeof button.callback_data === 'string'
          ? [{ text: button.text, callback_data: button.callback_data }]
          : [],
      ),
    ),
  }))
  .optional()
  .catch(undefined);

const callbackQuery = z.object({
  id: z.string(),
  data: z.string(),
  from: z.object({ id: z.number(), username: lenient(z.string()) }),
  message: z.object({
    message_id: z.number(),
    message_thread_id: lenient(z.number()),
    chat: z.object({ id: z.number(), type: lenient(z.string()) }),
    reply_markup: inlineKeyboard,
  }),
});

const FETCH_BOT_USERNAME_TIMEOUT_MS = 5000;

const getMeReply = z.looseObject({
  ok: z.boolean(),
  result: lenient(z.looseObject({ username: lenient(z.string()) })),
});

export async function fetchBotUsername(token: string): Promise<string | null> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getMe`, {
      signal: AbortSignal.timeout(FETCH_BOT_USERNAME_TIMEOUT_MS),
    });
    const decoded = getMeReply.safeParse(await res.json());
    return decoded.success && decoded.data.ok ? (decoded.data.result?.username ?? null) : null;
  } catch (err) {
    log.warn('Telegram getMe failed', { err });
    return null;
  }
}

function isGroupPlatformId(platformId: string): boolean {
  const id = platformId.split(':').pop() ?? '';
  return id.startsWith('-');
}

interface InboundFields {
  text: string;
  authorUserId: string | null;
}

const inboundContent = z.looseObject({
  text: lenient(z.string()),
  author: lenient(z.looseObject({ userId: lenient(z.string()) })),
});

function readInboundFields(message: InboundMessage): InboundFields {
  if (message.kind !== 'chat-sdk' || !message.content || typeof message.content !== 'object') {
    return { text: '', authorUserId: null };
  }
  const c = inboundContent.safeParse(message.content);
  if (!c.success) return { text: '', authorUserId: null };
  return { text: c.data.text ?? '', authorUserId: c.data.author?.userId ?? null };
}

async function sendPairingConfirmation(token: string, platformId: string): Promise<void> {
  const chatId = platformId.split(':').slice(1).join(':');
  if (!chatId) return;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: "Pairing success! I'm spinning up the agent now, you'll get a message from them shortly.",
      }),
    });
    if (!res.ok) {
      log.warn('Telegram pairing confirmation non-OK', { status: res.status });
    }
  } catch (err) {
    log.warn('Telegram pairing confirmation failed', { err });
  }
}

export function createPairingInterceptor(
  botUsernamePromise: Promise<string | null>,
  hostOnInbound: ChannelSetup['onInbound'],
  token: string,
  hostLifecycle?: Pick<
    ChannelSetup,
    'onInboundObserved' | 'waitForHostReady' | 'completeInboundWithoutRouting' | 'consumeInboundAtomically'
  >,
): ChannelSetup['onInbound'] {
  return async (platformId, threadId, message) => {
    const { text, authorUserId } = readInboundFields(message);
    if (!text) return hostOnInbound(platformId, threadId, message);

    const isControlCandidate = extractPairingCandidateCode(text) !== null;
    let knownPairing = false;
    let pairingMessageState: PairingMessageState | null = null;
    let pairingClaim: PairingRecord | null = null;
    try {
      pairingMessageState = isControlCandidate ? readPairingCandidateState(text) : null;
      const botUsername = await botUsernamePromise;
      if (!botUsername) {
        if (!isControlCandidate) return hostOnInbound(platformId, threadId, message);
        knownPairing = pairingMessageState?.kind === 'known';
        if (!knownPairing) {
          hostLifecycle?.onInboundObserved?.(platformId, threadId, message);
          return hostOnInbound(platformId, threadId, message);
        }
        hostLifecycle?.completeInboundWithoutRouting?.(platformId, threadId, redactTelegramControlCandidate(message));
        return;
      }
      if (!extractCode(text, botUsername) && pairingMessageState) {
        pairingMessageState = { kind: 'ordinary', code: pairingMessageState.code };
      }
      knownPairing = pairingMessageState?.kind === 'known';
      const pairingControlAtArrival =
        pairingMessageState?.kind === 'known' || pairingMessageState?.kind === 'wrong-attempt';
      if (isControlCandidate && pairingMessageState?.kind === 'ordinary') {
        hostLifecycle?.onInboundObserved?.(platformId, threadId, message);
      }

      const ready = (await hostLifecycle?.waitForHostReady?.()) ?? true;
      if (!ready) {
        if (pairingControlAtArrival) {
          hostLifecycle?.completeInboundWithoutRouting?.(platformId, threadId, redactTelegramControlCandidate(message));
        }
        return;
      }
      if (isControlCandidate && pairingMessageState?.kind === 'ordinary') {
        return hostOnInbound(platformId, threadId, message);
      }
      if (!pairingMessageState) return hostOnInbound(platformId, threadId, message);
      if (!hostLifecycle?.consumeInboundAtomically) {
        throw new Error('Telegram pairing requires synchronous atomic inbound consumption');
      }
      const claimDecision: { result: ReturnType<typeof tryClaimPairingInCurrentTransaction> | null } = {
        result: null,
      };
      const atomicOutcome = hostLifecycle.consumeInboundAtomically(
        platformId,
        threadId,
        redactTelegramControlCandidate(message),
        () => {
          claimDecision.result = tryClaimPairingInCurrentTransaction(
            {
              text,
              botUsername,
              platformId,
              isGroup: isGroupPlatformId(platformId),
              adminUserId: authorUserId,
            },
            pairingMessageState!,
          );
          return claimDecision.result.kind === 'not-pairing'
            ? { kind: 'not-intercepted' as const }
            : claimDecision.result.kind === 'rejected'
              ? { kind: 'rejected' as const }
              : { kind: 'intercepted' as const };
        },
      );
      if (atomicOutcome.kind === 'already-consumed') return;
      const claimResult = claimDecision.result;
      if (!claimResult) throw new Error('Telegram pairing atomic consume returned without a claim decision');
      if (claimResult.kind !== 'claimed') {
        if (claimResult.kind === 'known' || claimResult.kind === 'rejected') {
          return;
        }
        return hostOnInbound(platformId, threadId, message);
      }
      pairingClaim = claimResult.record;
      const registration = pairingClaim.registration!;
      if (!registration.claimId) throw new Error(`Pairing ${pairingClaim.code} claim has no fencing id`);
      const completion = await completePairingRegistration(pairingClaim.code, registration.claimId, () =>
        runMessagingRegistrationTransaction(() => {
          const existing = getMessagingGroupByPlatform('telegram', platformId);
          if (existing) {
            updateMessagingGroup(existing.id, {
              is_group: registration.isGroup ? 1 : 0,
            });
          } else {
            createMessagingGroup({
              id: newId('mg'),
              channel_type: 'telegram',
              platform_id: platformId,
              name: registration.name,
              is_group: registration.isGroup ? 1 : 0,
              unknown_sender_policy: 'strict',
              created_at: new Date().toISOString(),
            });
          }

          const pairedUserId = `telegram:${registration.adminUserId}`;
          upsertUser({
            id: pairedUserId,
            kind: 'telegram',
            display_name: null,
            created_at: new Date().toISOString(),
          });

          let promotedToOwner = false;
          if (!hasAnyOwner()) {
            grantRole({
              user_id: pairedUserId,
              role: 'owner',
              agent_group_id: null,
              granted_by: null,
              granted_at: new Date().toISOString(),
            });
            promotedToOwner = true;
          }
          return { pairedUserId, promotedToOwner };
        }),
      );
      pairingClaim = completion.pairing;
      const { pairedUserId, promotedToOwner } = completion.value;

      log.info('Telegram pairing accepted — chat registered', {
        platformId,
        pairedUser: pairedUserId,
        promotedToOwner,
        intent: pairingClaim.intent,
      });

      await sendPairingConfirmation(token, platformId);
    } catch (err) {
      const failedClaimId = pairingClaim?.registration?.claimId;
      if (pairingClaim?.status === 'registering' && failedClaimId) {
        try {
          await failPairingRegistration(pairingClaim.code, failedClaimId, err);
        } catch (statusErr) {
          log.error('Could not publish Telegram pairing registration failure', {
            err: statusErr,
            code: pairingClaim.code,
          });
        }
      }
      if (isControlCandidate) {
        if (!knownPairing) {
          try {
            hostLifecycle?.completeInboundWithoutRouting?.(
              platformId,
              threadId,
              redactTelegramControlCandidate(message),
            );
          } catch (terminalErr) {
            log.error('Could not terminalize failed Telegram control candidate', { err: terminalErr, platformId });
          }
        }
        log.error('Telegram pairing handling failed — secret message dropped, re-run pairing', {
          err,
          platformId,
          intent: pairingClaim?.intent,
        });
        return;
      }
      log.error('Telegram pairing interceptor error', { err });
      return hostOnInbound(platformId, threadId, message);
    }
  };
}

registerChannelAdapter('telegram', {
  factory: () => {
    const env = readEnvFile(['TELEGRAM_BOT_TOKEN', 'NANOCLAW_TELEGRAM_RICH_TEXT', 'NANOCLAW_TELEGRAM_PREVIEW']);
    if (!env.TELEGRAM_BOT_TOKEN) return null;
    const token = env.TELEGRAM_BOT_TOKEN;
    const richTextEnabled = env.NANOCLAW_TELEGRAM_RICH_TEXT !== '0';
    const previewEnabled = telegramPreviewEnabled(env);
    if (!previewEnabled) log.info('Telegram reply preview disabled (NANOCLAW_TELEGRAM_PREVIEW=0)');
    const progress = createTelegramProgress({
      token,
      locale: 'zh-CN',
      statePath: path.join(DATA_DIR, 'telegram-progress.json'),
    });
    if (!richTextEnabled) {
      log.info('Telegram native rich text disabled (NANOCLAW_TELEGRAM_RICH_TEXT=0) — using legacy markdown');
    }
    const telegramAdapter = createTelegramAdapter({
      botToken: token,
      mode: 'polling',
      // Telegram persists allowed_updates server-side per bot — both
      // `setWebhook` and `getUpdates` write the same slot — and polling with
      // `allowed_updates=undefined` silently reuses whatever an earlier call set.
      longPolling: {
        allowedUpdates: ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'callback_query'],
      },
    });
    if (!applyLinkPreviewChoiceToAdapter(telegramAdapter)) {
      log.error('Telegram adapter has no telegramFetch; link previews stay on for its legacy sends');
    }
    const editReplyMarkup = makeEditMessageReplyMarkup(token);
    const editMessageText = makeEditMessageText(token, richTextEnabled);
    const answerCallback = makeAnswerCallbackQuery(token);
    const callbackAnswers = takeOverTelegramCallbackAnswers(telegramAdapter, {
      answer: answerCallback,
      isClaimed: isClaimedTelegramCallback,
    });
    void verifyCallbackQueryAllowed(token);
    const bridge = createChatSdkBridge({
      adapter: telegramAdapter,
      concurrency: 'concurrent',
      extractReplyContext,
      extractTopicContext,
      extractCommandContext: (event) => telegramCommandContext(event.raw),
      onUnhandledAction: async (event) => {
        if (!isClaimedTelegramCallback(event.actionId)) return;
        const callback = coerceTelegramCallback(event.raw);
        if (!callback) {
          log.warn('Telegram callback raw shape unexpected — dropping', { actionId: event.actionId });
          return;
        }
        await callbackAnswers.handle(callback.id, (answerCallbackQuery) =>
          handleTelegramCallback({
            callback,
            editMessageReplyMarkup: editReplyMarkup,
            editMessageText,
            answerCallbackQuery,
          }),
        );
      },
      supportsThreads: true,
      transformOutboundText: sanitizeTelegramLegacyMarkdown,
      maxTextLength: TELEGRAM_LEGACY_MESSAGE_LIMIT,
    });

    const botUsernamePromise = fetchBotUsername(token);

    const wrapped: ChannelAdapter = {
      ...bridge,
      streamingMode(platformId, threadId) {
        return previewEnabled && progressChat(threadId ?? platformId) !== null ? 'edit' : 'none';
      },
      async updatePreview(target, content, signal) {
        const chat = previewEnabled ? progressChat(target.threadId ?? target.platformId) : null;
        if (!chat) return { ok: false, permanent: true, reason: 'not a telegram chat' };
        return progress.update({ ...chat, turnId: target.turnId }, content, signal);
      },
      async closePreview(target) {
        await progress.close(target.turnId);
      },
      async editReplyMarkup(platformId, _threadId, platformMessageId, buttons) {
        const chat = progressChat(platformId);
        const messageId = decodeTelegramMessageId(platformMessageId);
        if (!chat || messageId === null) throw new Error('not a telegram message');
        await editReplyMarkup({
          chat_id: Number(chat.chatId),
          message_id: messageId,
          reply_markup: {
            inline_keyboard: buttons.map((row) =>
              row.map((b) =>
                'disabled' in b ? { text: b.text, disabled: {} } : { text: b.text, callback_data: b.data },
              ),
            ),
          },
        });
      },
      async setup(hostConfig: ChannelSetup) {
        if (previewEnabled)
          void progress.cleanupLeftovers().catch((err) => log.debug('Progress cleanup failed', { err }));
        installForumTopicTap(telegramAdapter, () => hostConfig.waitForHostReady?.() ?? Promise.resolve(true));
        const intercepted: ChannelSetup = {
          ...hostConfig,
          onInboundObserved(platformId, threadId, message) {
            const { text } = readInboundFields(message);
            const looksLikePairingCode = extractPairingCandidateCode(text) !== null;
            if (!looksLikePairingCode) {
              hostConfig.onInboundObserved?.(platformId, threadId, message);
              return;
            }
            hostConfig.onInboundObserved?.(platformId, threadId, redactTelegramControlCandidate(message));
          },
          onInbound: createPairingInterceptor(botUsernamePromise, hostConfig.onInbound, token, hostConfig),
        };
        return bridge.setup(intercepted);
      },
      async deliver(platformId, threadId, outbound, receiptController) {
        const message = telegramDisplayCardAsText(outbound);
        const content = contentRecord(message.content);
        if (message.kind === 'telegram_voice' && !message.files?.[0]) {
          throw new Error('telegram_voice delivery missing voice file');
        }
        const sendTelegramText = async (textMessage: typeof message): Promise<string | undefined> => {
          const textContent = contentRecord(textMessage.content);
          const legacyMessage = withPlainRichBlocks(textMessage);
          const outboundPath = selectTelegramOutboundPath(textMessage);
          const readingText = telegramReadingText(textContent);
          if (textContent?.operation === 'edit' && readingText) {
            const targetId =
              typeof textContent.messageId === 'string' ? decodeTelegramMessageId(textContent.messageId) : null;
            if (targetId !== null) {
              const rows = textContent.inline_keyboard;
              await editTelegramReadingMessage(
                token,
                {
                  ...readingText,
                  chat_id: decodeTelegramThreadId(threadId ?? platformId).chatId,
                  message_id: targetId,
                  reply_markup: Array.isArray(rows) && rows.length > 0 ? { inline_keyboard: rows } : undefined,
                },
                richTextEnabled,
                receiptController,
              );
              return undefined;
            }
          }
          if (textContent?.operation === 'edit') {
            return routeTelegramRichEditOrLegacy({
              message: textMessage,
              threadId,
              platformId,
              richTextEnabled,
              richEdit: (a) => editTelegramRichMessage(token, a, receiptController),
              legacyEdit: () => bridge.deliver(platformId, threadId, legacyMessage, receiptController),
            });
          }
          if (outboundPath === 'keyboard') {
            const kbText = textContent?.text;
            if (typeof kbText !== 'string') throw new Error('telegram keyboard delivery without text');
            const tid = threadId ?? platformId;
            const decoded = decodeTelegramThreadId(tid);
            const rows = textContent?.inline_keyboard;
            const baseMarkup = Array.isArray(rows) && rows.length > 0 ? { inline_keyboard: rows } : undefined;
            const forceReply = textContent?.force_reply === true;
            const replyMarkup = forceReply
              ? { inline_keyboard: baseMarkup?.inline_keyboard ?? [], force_reply: true }
              : baseMarkup;
            if (readingText) {
              const sentId = await sendTelegramReadingMessage(
                token,
                {
                  ...readingText,
                  chat_id: decoded.chatId,
                  message_thread_id: decoded.messageThreadId,
                  reply_markup: replyMarkup,
                  disable_notification: textContent!.silent === true || undefined,
                },
                richTextEnabled,
                receiptController,
              );
              return sentId;
            }
            const sendKeyboard = async (markup: typeof replyMarkup): Promise<string | undefined> => {
              const legacyDeliver = async (): Promise<string> => {
                const result = await sendTelegramMessageWithKeyboard(
                  token,
                  {
                    chat_id: decoded.chatId,
                    message_thread_id: decoded.messageThreadId,
                    text: sanitizeTelegramLegacyMarkdown(degradeTelegramRichBlocks(kbText)),
                    reply_markup: markup,
                  },
                  receiptController,
                );
                return result.id;
              };
              const direct = telegramDirectSend(textContent!);
              const sentId = direct
                ? await routeTelegramExplicitBlocksOrLegacy({
                    blocks: Array.isArray(direct.blocks) ? [...direct.blocks] : null,
                    threadId,
                    platformId,
                    richTextEnabled,
                    replyMarkup: markup,
                    richSend: (a) => sendTelegramRichMessage(token, a, receiptController),
                    legacyDeliver,
                  })
                : await routeTelegramRichOrLegacy({
                    message: textMessage,
                    threadId,
                    platformId,
                    richTextEnabled,
                    replyMarkup: markup,
                    richSend: (a) => sendTelegramRichMessage(token, a, receiptController),
                    legacyDeliver,
                  });
              return sentId;
            };
            if (!forceReply) return sendKeyboard(replyMarkup);
            try {
              return await sendKeyboard(replyMarkup);
            } catch (err) {
              if (err instanceof DeadTargetDeliveryError || !(err instanceof Error)) throw err;
              if (!/with keyboard failed: 4\d\d/u.test(err.message)) throw err;
              log.warn('telegram force_reply refused; sending the card without the reply box', {
                chatId: decoded.chatId,
                reason: err.message.slice(0, 300),
              });
              return sendKeyboard(baseMarkup);
            }
          }
          return routeTelegramRichOrLegacy({
            message: textMessage,
            threadId,
            platformId,
            richTextEnabled,
            richSend: (a) => sendTelegramRichMessage(token, a, receiptController),
            legacyDeliver: () => bridge.deliver(platformId, threadId, legacyMessage, receiptController),
          });
        };

        if (!message.files?.[0]) return sendTelegramText(message);

        const sendFiles = async (): Promise<string | undefined> => {
          const media = toTelegramMedia(message)!;
          const tid = threadId ?? platformId;
          const decoded = decodeTelegramThreadId(tid);
          const rawCaption =
            message.kind === 'telegram_voice'
              ? typeof content?.caption === 'string'
                ? content.caption
                : undefined
              : typeof content?.text === 'string'
                ? content.text
                : typeof content?.markdown === 'string'
                  ? content.markdown
                  : undefined;
          const rows = content?.inline_keyboard;
          const caption = rawCaption ? sanitizeTelegramLegacyMarkdownWithSafety(rawCaption) : undefined;
          if (caption && !caption.markdownSafe) {
            log.info('Telegram caption not legacy-Markdown-safe; sending without parse_mode', {
              kind: message.kind,
              mediaKind: media.kind,
            });
          }
          return sendTelegramComposition(
            token,
            {
              chatId: decoded.chatId,
              messageThreadId: decoded.messageThreadId,
              media,
              text: rawCaption,
              captionText: caption?.text,
              captionParseMode: caption?.markdownSafe ? 'Markdown' : undefined,
              replyMarkup: Array.isArray(rows) && rows.length > 0 ? { inline_keyboard: rows } : undefined,
              replyToMessageId:
                message.kind === 'telegram_voice' && typeof content?.reply_to === 'string'
                  ? (decodeTelegramMessageId(content.reply_to) ?? undefined)
                  : undefined,
              sendTextOnly: () => sendTelegramText({ ...message, files: [] }),
            },
            receiptController,
          );
        };

        const buttonRows = content?.inline_keyboard;
        return routeTelegramRichMediaOrFiles({
          message,
          threadId,
          platformId,
          richTextEnabled,
          replyMarkup: Array.isArray(buttonRows) && buttonRows.length > 0 ? { inline_keyboard: buttonRows } : undefined,
          richMediaSend: (a) => sendTelegramRichMediaMessage(token, a, receiptController),
          filesDeliver: sendFiles,
        });
      },
    };
    return wrapped;
  },
});
