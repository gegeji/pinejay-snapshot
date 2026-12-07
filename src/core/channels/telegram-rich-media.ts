/**
 * Telegram replies that carry files, sent as one rich message.
 *
 * The Bot API lets `sendRichMessage` declare uploaded files in
 * `rich_message.media` (each entry `{id, media}` where `media` is an
 * `attach://<part>` reference) and place them in the Markdown with
 * `tg://photo|video|audio|document?id=<id>` blocks. This module decides which
 * messages qualify and builds that request; it never performs I/O, so the
 * candidate rules and the request shape are tested without a network. Sending,
 * result classification and the fall back to the per-file senders live in
 * telegram.ts next to the other rich senders.
 */
import { isQuestionCard } from '../../shared/channels/ask-question.js';
import { TELEGRAM_RICH_MAX_CODEPOINTS } from '../../shared/channels/telegram-rich-message.js';
import type { OutboundFile } from '../../shared/channels/adapter.js';
import { mimeForFilename } from '../../shared/util/mime-extension.js';
import { mediaKindForMime } from './telegram-media.js';

export const TELEGRAM_RICH_MAX_MEDIA = 50;
export const TELEGRAM_RICH_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;

export type TelegramRichMediaType = 'photo' | 'video' | 'audio' | 'document';

export interface TelegramRichMediaItem {
  /** Referenced from the Markdown; 1-64 characters of A-Za-z0-9_-. */
  id: string;
  part: string;
  type: TelegramRichMediaType;
  file: OutboundFile;
  mimeType: string;
}

export interface TelegramRichMediaPlan {
  items: TelegramRichMediaItem[];
  markdown: string;
  codepoints: number;
}

export function richMediaCandidate(message: {
  kind: string;
  content?: unknown;
  files?: OutboundFile[];
}): string | null {
  if (message.kind !== 'chat') return null;
  const count = message.files?.length ?? 0;
  if (count < 1 || count > TELEGRAM_RICH_MAX_MEDIA) return null;
  const content = message.content as Record<string, unknown> | undefined;
  if (!content) return null;
  if (content.operation || content.telegram_direct || isQuestionCard(content)) return null;
  const raw =
    typeof content.markdown === 'string' ? content.markdown : typeof content.text === 'string' ? content.text : null;
  if (!raw || raw.trim().length === 0) return null;
  return raw;
}

export function planTelegramRichMedia(files: OutboundFile[], compiledBody: string): TelegramRichMediaPlan | null {
  if (files.length < 1 || files.length > TELEGRAM_RICH_MAX_MEDIA) return null;
  const items: TelegramRichMediaItem[] = [];
  for (const [index, file] of files.entries()) {
    if (file.data.byteLength > TELEGRAM_RICH_UPLOAD_MAX_BYTES) return null;
    const mimeType = file.mimeType ?? mimeForFilename(file.filename) ?? 'application/octet-stream';
    const kind = mediaKindForMime(mimeType, file.data.byteLength);
    const type: TelegramRichMediaType = kind === 'voice' ? 'audio' : kind;
    items.push({ id: `f${index + 1}`, part: `f${index + 1}`, type, file, mimeType });
  }
  const blocks = items.map((item) => `![](tg://${item.type}?id=${item.id})`).join('\n\n');
  const markdown = `${blocks}\n\n${compiledBody}`;
  const codepoints = Array.from(markdown).length;
  if (codepoints > TELEGRAM_RICH_MAX_CODEPOINTS) return null;
  return { items, markdown, codepoints };
}

export function telegramRichMediaPayload(plan: TelegramRichMediaPlan): {
  markdown: string;
  media: { id: string; media: { type: TelegramRichMediaType; media: string } }[];
} {
  return {
    markdown: plan.markdown,
    media: plan.items.map((item) => ({ id: item.id, media: { type: item.type, media: `attach://${item.part}` } })),
  };
}

export function buildTelegramRichMediaForm(args: {
  chat_id: string;
  message_thread_id?: number;
  reply_markup?: unknown;
  plan: TelegramRichMediaPlan;
}): FormData {
  const form = new FormData();
  form.set('chat_id', args.chat_id);
  if (args.message_thread_id != null) form.set('message_thread_id', String(args.message_thread_id));
  form.set('rich_message', JSON.stringify(telegramRichMediaPayload(args.plan)));
  if (args.reply_markup) form.set('reply_markup', JSON.stringify(args.reply_markup));
  for (const item of args.plan.items) {
    const bytes = new Uint8Array(item.file.data.byteLength);
    bytes.set(item.file.data);
    form.set(item.part, new Blob([bytes], { type: item.mimeType }), item.file.filename);
  }
  return form;
}
