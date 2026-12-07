import { z } from 'zod';

import { DeadTargetDeliveryError, PermanentDeliveryError } from '../delivery/delivery-errors.js';
import { log } from '../../shared/log.js';
import { mimeForFilename } from '../../shared/util/mime-extension.js';
import { classifyTelegramDeliveryError } from '../../shared/channels/telegram-dead-target.js';
import type { OutboundFile, PlatformCallPart, PlatformCallReceiptController } from '../../shared/channels/adapter.js';

export function lenient<Schema extends z.ZodType>(schema: Schema) {
  return schema.optional().catch(undefined);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

const sentMessage = z.looseObject({ message_id: z.number(), chat: z.looseObject({ id: z.number() }) });

const sentMessageReply = z.looseObject({ ok: z.boolean(), result: lenient(sentMessage) });

const sentAlbumReply = z.looseObject({
  ok: z.boolean(),
  result: z
    .array(z.unknown())
    .transform((items) =>
      items.flatMap((entry) => {
        const decoded = sentMessage.safeParse(entry);
        return decoded.success ? [decoded.data] : [];
      }),
    )
    .optional()
    .catch(undefined),
});

export function decodeSentMessageId(reply: unknown): string | null {
  const decoded = sentMessageReply.safeParse(reply);
  if (!decoded.success || !decoded.data.ok || !decoded.data.result) return null;
  return `${decoded.data.result.chat.id}:${decoded.data.result.message_id}`;
}

export function isTelegramOkReply(body: unknown): boolean {
  const decoded = z.looseObject({ ok: z.boolean() }).safeParse(body);
  return decoded.success && decoded.data.ok;
}

const errorReply = z.looseObject({ error_code: lenient(z.number()), description: lenient(z.string()) });

export function decodeTelegramErrorReply(body: unknown): { error_code?: number; description?: string } | null {
  const decoded = errorReply.safeParse(body);
  return decoded.success ? decoded.data : null;
}

function sendPlatformCallWithReceipt(
  controller: PlatformCallReceiptController | undefined,
  part: PlatformCallPart,
  call: () => Promise<string | undefined>,
): Promise<string | undefined> {
  return controller ? controller.send(part, call) : call();
}

export type TelegramMediaKind = 'photo' | 'document' | 'voice' | 'video' | 'audio';

export interface TelegramMedia {
  kind: TelegramMediaKind;
  data: Buffer;
  filename: string;
  mimeType: string;
}

export interface TelegramPhotoAlbum {
  kind: 'album';
  items: TelegramMedia[];
}

export interface TelegramFileSequence {
  kind: 'files';
  items: TelegramMedia[];
}

const MEDIA_METHOD: Record<TelegramMediaKind, { method: string; field: string }> = {
  photo: { method: 'sendPhoto', field: 'photo' },
  document: { method: 'sendDocument', field: 'document' },
  voice: { method: 'sendVoice', field: 'voice' },
  video: { method: 'sendVideo', field: 'video' },
  audio: { method: 'sendAudio', field: 'audio' },
};

const TELEGRAM_PHOTO_MAX_BYTES = 10 * 1024 * 1024;

const TELEGRAM_REQUEST_REJECTED_CODES: ReadonlySet<number> = new Set([400, 413]);

class TelegramMediaRejectedError extends PermanentDeliveryError {
  readonly errorCode: number;

  constructor(message: string, method: string, errorCode: number, description: string | undefined, throwSite: string) {
    super(message, {
      reason: 'telegram-media-rejected',
      throwSite,
      errorClass: 'TelegramMediaRejected',
      evidence: {
        channelType: 'telegram',
        method,
        errorCode,
        ...(description ? { description: description.slice(0, 200) } : {}),
      },
    });
    this.name = 'TelegramMediaRejectedError';
    this.errorCode = errorCode;
  }
}

function telegramErrorFields(status: number, body: string): { errorCode: number; description?: string } {
  try {
    const json = decodeTelegramErrorReply(JSON.parse(body));
    if (!json) return { errorCode: status };
    return { errorCode: json.error_code ?? status, description: json.description };
  } catch {
    return { errorCode: status };
  }
}

function telegramMediaFailure(method: string, status: number, body: string, throwSite: string): Error {
  const suffix = body.trim() ? `: ${body.trim().slice(0, 500)}` : '';
  const message = `Telegram ${method} failed: ${status}${suffix}`;
  if (classifyTelegramDeliveryError(status, body)) {
    return new DeadTargetDeliveryError(message, {
      reason: 'telegram-dead-target',
      throwSite,
      errorClass: 'DeadTargetError',
    });
  }
  const { errorCode, description } = telegramErrorFields(status, body);
  if (TELEGRAM_REQUEST_REJECTED_CODES.has(errorCode)) {
    return new TelegramMediaRejectedError(message, method, errorCode, description, throwSite);
  }
  return new Error(message);
}

export const TELEGRAM_CAPTION_LIMIT = 1024;

export function mediaKindForMime(mimeType: string | undefined, byteLength: number): TelegramMediaKind {
  const mime = mimeType?.toLowerCase() ?? '';
  if (mime.startsWith('image/')) {
    if (mime === 'image/svg+xml' || byteLength > TELEGRAM_PHOTO_MAX_BYTES) return 'document';
    return 'photo';
  }
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'document';
}

export function toTelegramMedia(message: {
  kind: string;
  content?: unknown;
  files?: OutboundFile[];
}): TelegramMedia | TelegramPhotoAlbum | TelegramFileSequence | undefined {
  const file = message.files?.[0];
  if (!file) return undefined;
  if (message.kind !== 'telegram_voice' && message.files!.length >= 2) {
    const items = message.files!.map((f) => {
      const mimeType = f.mimeType ?? mimeForFilename(f.filename) ?? 'application/octet-stream';
      return { kind: mediaKindForMime(mimeType, f.data.byteLength), data: f.data, filename: f.filename, mimeType };
    });
    return items.every((item) => item.kind === 'photo') ? { kind: 'album', items } : { kind: 'files', items };
  }
  if (message.files!.length > 1) {
    log.warn('Telegram voice reply carries one voice note; extra files dropped', {
      kept: file.filename,
      dropped: message.files!.slice(1).map((f) => f.filename),
    });
  }
  const mimeType = file.mimeType ?? mimeForFilename(file.filename) ?? 'application/octet-stream';
  const kind = message.kind === 'telegram_voice' ? 'voice' : mediaKindForMime(mimeType, file.data.byteLength);
  return { kind, data: file.data, filename: file.filename, mimeType };
}

interface MediaSendArgs {
  chat_id: string;
  message_thread_id?: number;
  media: TelegramMedia;
  caption?: string;
  parse_mode?: string;
  reply_markup?: unknown;
  reply_to_message_id?: number;
}

async function sendTelegramMediaWithBotApi(
  token: string,
  args: MediaSendArgs,
  receiptController?: PlatformCallReceiptController,
): Promise<{ id: string }> {
  const { method, field } = MEDIA_METHOD[args.media.kind];
  const id = await sendPlatformCallWithReceipt(
    receiptController,
    {
      kind: `telegram.${method}`,
      content: JSON.stringify({
        chat_id: args.chat_id,
        message_thread_id: args.message_thread_id,
        caption: args.caption,
        parse_mode: args.parse_mode,
        reply_markup: args.reply_markup,
        reply_to_message_id: args.reply_to_message_id,
      }),
      files: [{ filename: args.media.filename, data: args.media.data, mimeType: args.media.mimeType }],
    },
    async () => {
      const post = async (parseMode: string | undefined): Promise<Response> => {
        const form = new FormData();
        form.set('chat_id', args.chat_id);
        if (args.message_thread_id != null) form.set('message_thread_id', String(args.message_thread_id));
        if (args.caption) {
          form.set('caption', args.caption);
          if (parseMode) form.set('parse_mode', parseMode);
        }
        if (args.reply_markup) form.set('reply_markup', JSON.stringify(args.reply_markup));
        if (args.reply_to_message_id != null) {
          form.set(
            'reply_parameters',
            JSON.stringify({ message_id: args.reply_to_message_id, allow_sending_without_reply: true }),
          );
        }
        // Node's BlobPart does not accept Buffer<ArrayBufferLike>. Copy into a
        // standalone Uint8Array so it cannot retain a SharedArrayBuffer-backed view.
        const bytes = new Uint8Array(args.media.data.byteLength);
        bytes.set(args.media.data);
        form.set(field, new Blob([bytes], { type: args.media.mimeType }), args.media.filename);

        return fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', body: form });
      };

      let res = await post(args.parse_mode);
      let body = res.ok ? '' : await res.text().catch(() => '');
      if (
        !res.ok &&
        args.parse_mode &&
        args.caption &&
        res.status >= 400 &&
        res.status < 500 &&
        res.status !== 429 &&
        !classifyTelegramDeliveryError(res.status, body)
      ) {
        log.warn('Telegram media send rejected; retrying without parse_mode', {
          method,
          status: res.status,
          body: body.trim().slice(0, 200),
        });
        res = await post(undefined);
        body = res.ok ? '' : await res.text().catch(() => '');
      }
      if (!res.ok) {
        throw telegramMediaFailure(
          method,
          res.status,
          body,
          'src/core/channels/telegram-media.ts:sendTelegramMediaWithBotApi',
        );
      }
      const sentId = decodeSentMessageId(await res.json());
      if (sentId === null) throw new Error(`Telegram ${method} returned not-ok`);
      log.info('telegram media sent', {
        method,
        mimeType: args.media.mimeType,
        bytes: args.media.data.byteLength,
        withCaption: Boolean(args.caption),
        withKeyboard: Boolean(args.reply_markup),
      });
      return sentId;
    },
  );
  if (!id) {
    throw new Error(`Telegram ${method} succeeded without a platform message id`);
  }
  return { id };
}

export interface TextWithMediaArgs {
  chat_id: string;
  message_thread_id?: number;
  caption?: string;
  parse_mode?: string;
  reply_markup?: unknown;
  reply_to_message_id?: number;
  data: Buffer;
  filename: string;
  mimeType: string;
}

function textWith(kind: TelegramMediaKind) {
  return async (
    token: string,
    args: TextWithMediaArgs,
    receiptController?: PlatformCallReceiptController,
  ): Promise<{
    id: string;
  }> => {
    const send = (as: TelegramMediaKind) =>
      sendTelegramMediaWithBotApi(
        token,
        {
          chat_id: args.chat_id,
          message_thread_id: args.message_thread_id,
          caption: args.caption,
          parse_mode: args.parse_mode,
          reply_markup: args.reply_markup,
          reply_to_message_id: args.reply_to_message_id,
          media: { kind: as, data: args.data, filename: args.filename, mimeType: args.mimeType },
        },
        receiptController,
      );
    if (kind !== 'photo') return send(kind);
    try {
      return await send('photo');
    } catch (err) {
      // sendPhoto refuses images it cannot render (dimensions, aspect ratio,
      // encoding) with a 400, the same way it would an oversized one. As a
      // file the reader still gets the bytes, as with the size check above.
      // A 413 is too large for sendDocument as well.
      if (!(err instanceof TelegramMediaRejectedError) || err.errorCode !== 400) throw err;
      log.warn('Telegram refused an image as a photo; sending it as a file', {
        mimeType: args.mimeType,
        bytes: args.data.byteLength,
        description: err.evidence?.description,
      });
      return send('document');
    }
  };
}

export const sendTextWithImage = textWith('photo');
export const sendTextWithDocument = textWith('document');
export const sendTextWithVoice = textWith('voice');
export const sendTextWithVideo = textWith('video');
export const sendTextWithAudio = textWith('audio');

const SENDERS: Record<
  TelegramMediaKind,
  (token: string, args: TextWithMediaArgs, receiptController?: PlatformCallReceiptController) => Promise<{ id: string }>
> = {
  photo: sendTextWithImage,
  document: sendTextWithDocument,
  voice: sendTextWithVoice,
  video: sendTextWithVideo,
  audio: sendTextWithAudio,
};

export interface CompositionArgs {
  chatId: string;
  messageThreadId?: number;
  media?: TelegramMedia | TelegramPhotoAlbum | TelegramFileSequence;
  text?: string;
  captionText?: string;
  captionParseMode?: string;
  replyMarkup?: unknown;
  replyToMessageId?: number;
  sendTextOnly: () => Promise<string | undefined>;
}

export async function sendTelegramComposition(
  token: string,
  args: CompositionArgs,
  receiptController?: PlatformCallReceiptController,
): Promise<string | undefined> {
  if (!args.media) return args.sendTextOnly();

  const caption = args.captionText ?? args.text;
  const captionLength =
    args.captionParseMode === 'Markdown'
      ? caption?.replace(/\[((?:\\.|[^\]\\])*)\]\((?:\\.|[^)\\])*\)/g, '$1').length
      : caption?.length;
  const fitsCaption = !captionLength || captionLength <= TELEGRAM_CAPTION_LIMIT;

  const refused: TelegramMediaRejectedError[] = [];
  let captionRefused = false;
  const attempt = async (captioned: boolean, send: () => Promise<string>): Promise<string | undefined> => {
    try {
      return await send();
    } catch (err) {
      if (!(err instanceof TelegramMediaRejectedError)) throw err;
      refused.push(err);
      if (captioned) captionRefused = true;
      return undefined;
    }
  };
  const finish = async (textAfter: boolean, id: string | undefined): Promise<string | undefined> => {
    const sentId = textAfter || captionRefused ? await args.sendTextOnly() : id;
    if (refused.length === 0) return sentId;
    if (refused.length === 1) throw refused[0];
    throw new PermanentDeliveryError(
      `Telegram refused ${refused.length} files: ${refused.map((e) => e.message).join('; ')}`,
      {
        reason: 'telegram-media-rejected',
        throwSite: 'src/core/channels/telegram-media.ts:sendTelegramComposition',
        errorClass: 'TelegramMediaRejected',
        evidence: { ...refused[0].evidence, refusedFiles: refused.length },
      },
    );
  };

  if (args.media.kind === 'album') {
    const tail = !fitsCaption || Boolean(args.replyMarkup);
    let id: string | undefined;
    for (let start = 0; start < args.media.items.length; start += 10) {
      const items = args.media.items.slice(start, start + 10);
      const batchCaption = !tail && start === 0 ? caption : undefined;
      const sent = await attempt(Boolean(batchCaption), async () =>
        items.length === 1
          ? (
              await sendTextWithImage(
                token,
                {
                  chat_id: args.chatId,
                  message_thread_id: args.messageThreadId,
                  caption: batchCaption,
                  parse_mode: batchCaption ? args.captionParseMode : undefined,
                  data: items[0].data,
                  filename: items[0].filename,
                  mimeType: items[0].mimeType,
                },
                receiptController,
              )
            ).id
          : await sendTelegramPhotoAlbum(token, args, items, batchCaption, receiptController),
      );
      id ??= sent;
    }
    return finish(tail, id);
  }
  if (args.media.kind === 'files') {
    const tail = !fitsCaption || Boolean(args.replyMarkup);
    let id: string | undefined;
    for (const [index, item] of args.media.items.entries()) {
      const itemCaption = !tail && index === 0 ? caption || undefined : undefined;
      const sent = await attempt(Boolean(itemCaption), async () => {
        const result = await SENDERS[item.kind](
          token,
          {
            chat_id: args.chatId,
            message_thread_id: args.messageThreadId,
            caption: itemCaption,
            parse_mode: itemCaption ? args.captionParseMode : undefined,
            data: item.data,
            filename: item.filename,
            mimeType: item.mimeType,
          },
          receiptController,
        );
        return result.id;
      });
      id ??= sent;
    }
    return finish(tail, id);
  }
  const send = SENDERS[args.media.kind];

  const media = args.media;
  if (fitsCaption) {
    const sent = await attempt(Boolean(caption), async () => {
      const result = await send(
        token,
        {
          chat_id: args.chatId,
          message_thread_id: args.messageThreadId,
          caption: caption || undefined,
          parse_mode: caption ? args.captionParseMode : undefined,
          reply_markup: args.replyMarkup,
          reply_to_message_id: args.replyToMessageId,
          data: media.data,
          filename: media.filename,
          mimeType: media.mimeType,
        },
        receiptController,
      );
      return result.id;
    });
    return finish(false, sent);
  }

  await attempt(false, async () => {
    const result = await send(
      token,
      {
        chat_id: args.chatId,
        message_thread_id: args.messageThreadId,
        data: media.data,
        filename: media.filename,
        mimeType: media.mimeType,
      },
      receiptController,
    );
    return result.id;
  });
  return finish(true, undefined);
}

async function sendTelegramPhotoAlbum(
  token: string,
  args: CompositionArgs,
  items: TelegramMedia[],
  caption: string | undefined,
  controller?: PlatformCallReceiptController,
): Promise<string> {
  const id = await sendPlatformCallWithReceipt(
    controller,
    {
      kind: 'telegram.sendMediaGroup',
      content: JSON.stringify({
        chat_id: args.chatId,
        message_thread_id: args.messageThreadId,
        caption,
        parse_mode: args.captionParseMode,
      }),
      files: items.map((item) => ({ filename: item.filename, data: item.data, mimeType: item.mimeType })),
    },
    async () => {
      const post = async (parseMode?: string) => {
        const form = new FormData();
        form.set('chat_id', args.chatId);
        if (args.messageThreadId !== undefined) form.set('message_thread_id', String(args.messageThreadId));
        form.set(
          'media',
          JSON.stringify(
            items.map((item, i) => {
              const bytes = new Uint8Array(item.data.byteLength);
              bytes.set(item.data);
              form.set(`photo${i}`, new Blob([bytes], { type: item.mimeType }), item.filename);
              return {
                type: 'photo',
                media: `attach://photo${i}`,
                ...(i === 0 && caption ? { caption, ...(parseMode ? { parse_mode: parseMode } : {}) } : {}),
              };
            }),
          ),
        );
        return fetch(`https://api.telegram.org/bot${token}/sendMediaGroup`, { method: 'POST', body: form });
      };
      let response = await post(args.captionParseMode);
      let body = response.ok ? '' : await response.text();
      if (!response.ok && caption && args.captionParseMode && response.status === 400 && /parse|entit/i.test(body)) {
        response = await post();
        body = response.ok ? '' : await response.text();
      }
      if (!response.ok) {
        throw telegramMediaFailure(
          'sendMediaGroup',
          response.status,
          body,
          'src/core/channels/telegram-media.ts:sendTelegramPhotoAlbum',
        );
      }
      const album = sentAlbumReply.safeParse(await response.json());
      const messages = album.success && album.data.ok ? album.data.result : undefined;
      const first = messages?.[0];
      if (!messages || messages.length !== items.length || !first)
        throw new Error('Telegram sendMediaGroup returned an incomplete album');
      return `${first.chat.id}:${first.message_id}`;
    },
  );
  if (!id) throw new Error('Telegram sendMediaGroup succeeded without a platform message id');
  return id;
}
