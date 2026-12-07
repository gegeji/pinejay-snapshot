/**
 * WeChat iLink bot protocol: HTTP calls, wire types and error classes.
 *
 * Follows Tencent's official channel plugin @tencent-weixin/openclaw-weixin
 * (MIT, release 2.4.10): the same endpoints, headers, base_info and
 * lossless parsing of uint64 identifiers. That plugin depends on the OpenClaw
 * runtime and cannot be used as a library, so the protocol is written here.
 */
import crypto from 'crypto';
import { z } from 'zod';

export const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com';
export const CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';

export const PROTOCOL_VERSION = '2.4.10';
const ILINK_APP_ID = 'bot';
const BOT_AGENT = 'Pinejay/1.0';

const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000;
const DEFAULT_API_TIMEOUT_MS = 15_000;
const DEFAULT_LIGHT_TIMEOUT_MS = 10_000;

export const SESSION_EXPIRED_ERRCODE = -14;

export const MessageType = { NONE: 0, USER: 1, BOT: 2 } as const;
export const MessageState = { NEW: 0, GENERATING: 1, FINISH: 2 } as const;
export const MessageItemType = { NONE: 0, TEXT: 1, IMAGE: 2, VOICE: 3, FILE: 4, VIDEO: 5 } as const;
export const UploadMediaType = { IMAGE: 1, VIDEO: 2, FILE: 3, VOICE: 4 } as const;

function lenient<Schema extends z.ZodType>(schema: Schema) {
  return schema.optional().catch(undefined);
}

function lenientList<Schema extends z.ZodType>(item: Schema) {
  return z
    .array(z.unknown())
    .transform((items) =>
      items.flatMap((entry) => {
        const decoded = item.safeParse(entry);
        return decoded.success ? [decoded.data] : [];
      }),
    )
    .optional()
    .catch(undefined);
}

const cdnMedia = z.looseObject({
  encrypt_query_param: lenient(z.string()),
  aes_key: lenient(z.string()),
  encrypt_type: lenient(z.number()),
  full_url: lenient(z.string()),
});
export type CDNMedia = z.infer<typeof cdnMedia>;

export interface MessageItem {
  [key: string]: unknown;
  type?: number;
  msg_id?: string;
  ref_msg?: { [key: string]: unknown; message_item?: MessageItem; title?: string; svr_id?: string };
  text_item?: { [key: string]: unknown; text?: string };
  image_item?: {
    [key: string]: unknown;
    media?: CDNMedia;
    thumb_media?: CDNMedia;
    aeskey?: string;
    mid_size?: number;
    hd_size?: number;
  };
  voice_item?: { [key: string]: unknown; media?: CDNMedia; encode_type?: number; playtime?: number; text?: string };
  file_item?: { [key: string]: unknown; media?: CDNMedia; file_name?: string; md5?: string; len?: string };
  video_item?: { [key: string]: unknown; media?: CDNMedia; video_size?: number; thumb_media?: CDNMedia };
}

const messageItem: z.ZodType<MessageItem> = z.lazy(() =>
  z.looseObject({
    type: lenient(z.number()),
    msg_id: lenient(z.string()),
    ref_msg: lenient(
      z.looseObject({ message_item: lenient(messageItem), title: lenient(z.string()), svr_id: lenient(z.string()) }),
    ),
    text_item: lenient(z.looseObject({ text: lenient(z.union([z.string(), z.number().transform(String)])) })),
    image_item: lenient(
      z.looseObject({
        media: lenient(cdnMedia),
        thumb_media: lenient(cdnMedia),
        aeskey: lenient(z.string()),
        mid_size: lenient(z.number()),
        hd_size: lenient(z.number()),
      }),
    ),
    voice_item: lenient(
      z.looseObject({
        media: lenient(cdnMedia),
        encode_type: lenient(z.number()),
        playtime: lenient(z.number()),
        text: lenient(z.string()),
      }),
    ),
    file_item: lenient(
      z.looseObject({
        media: lenient(cdnMedia),
        file_name: lenient(z.string()),
        md5: lenient(z.string()),
        len: lenient(z.string()),
      }),
    ),
    video_item: lenient(
      z.looseObject({ media: lenient(cdnMedia), video_size: lenient(z.number()), thumb_media: lenient(cdnMedia) }),
    ),
  }),
);

const weixinMessage = z.looseObject({
  seq: lenient(z.number()),
  message_id: lenient(z.string()),
  from_user_id: lenient(z.string()),
  to_user_id: lenient(z.string()),
  client_id: lenient(z.string()),
  create_time_ms: lenient(z.number()),
  session_id: lenient(z.string()),
  group_id: lenient(z.string()),
  message_type: lenient(z.number()),
  message_state: lenient(z.number()),
  item_list: lenientList(messageItem),
  context_token: lenient(z.string()),
});
export type WeixinMessage = z.infer<typeof weixinMessage>;

const apiStatus = {
  ret: z.number().optional(),
  errcode: z.number().optional(),
  errmsg: lenient(z.string()),
};

const getUpdatesResp = z.looseObject({
  ...apiStatus,
  msgs: lenientList(weixinMessage),
  get_updates_buf: lenient(z.string()),
  longpolling_timeout_ms: lenient(z.number()),
  clientTimedOut: lenient(z.literal(true)),
});
export type GetUpdatesResp = z.infer<typeof getUpdatesResp>;

export interface GetUploadUrlReq {
  filekey: string;
  media_type: number;
  to_user_id: string;
  rawsize: number;
  rawfilemd5: string;
  filesize: number;
  no_need_thumb: boolean;
  aeskey: string;
}

const getUploadUrlResp = z.looseObject({
  ...apiStatus,
  upload_param: lenient(z.string()),
  thumb_upload_param: lenient(z.string()),
  upload_full_url: lenient(z.string()),
});
export type GetUploadUrlResp = z.infer<typeof getUploadUrlResp>;

const sendMessageResp = z.looseObject({ ...apiStatus, message_id: lenient(z.string()) });
export type SendMessageResp = z.infer<typeof sendMessageResp>;

export type FetchLike = typeof fetch;

export class WechatPermanentError extends Error {
  readonly reason: string;
  constructor(message: string, reason: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WechatPermanentError';
    this.reason = reason;
  }
}

export class WechatApiError extends Error {
  readonly ret: number | undefined;
  readonly errcode: number | undefined;
  constructor(label: string, resp: { ret?: number; errcode?: number; errmsg?: string }) {
    super(`${label} ret=${resp.ret ?? '(none)'} errcode=${resp.errcode ?? '(none)'} errmsg=${resp.errmsg ?? '(none)'}`);
    this.name = 'WechatApiError';
    this.ret = resp.ret;
    this.errcode = resp.errcode;
  }

  get sessionExpired(): boolean {
    return this.ret === SESSION_EXPIRED_ERRCODE || this.errcode === SESSION_EXPIRED_ERRCODE;
  }
}

export class WechatHttpError extends Error {
  readonly status: number;
  constructor(label: string, status: number, body: string) {
    super(`${label} HTTP ${status}: ${body.slice(0, 500)}`);
    this.name = 'WechatHttpError';
    this.status = status;
  }
}

export function isApiFailure(resp: { ret?: number; errcode?: number }): boolean {
  return (resp.ret !== undefined && resp.ret !== 0) || (resp.errcode !== undefined && resp.errcode !== 0);
}

export function encodeClientVersion(version: string): number {
  const [major = 0, minor = 0, patch = 0] = version.split('.').map((part) => Number.parseInt(part, 10) || 0);
  return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff);
}

export function commonHeaders(): Record<string, string> {
  return {
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(encodeClientVersion(PROTOCOL_VERSION)),
  };
}

function randomWechatUin(): string {
  return Buffer.from(String(crypto.randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64');
}

export function baseInfo(): { channel_version: string; bot_agent: string } {
  return { channel_version: PROTOCOL_VERSION, bot_agent: BOT_AGENT };
}

const LOSSLESS_ID_FIELDS = new Set(['message_id', 'msg_id', 'svr_id']);

export function parseWeixinJson(rawText: string): unknown {
  let output = '';
  let index = 0;
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++];
      continue;
    }
    const stringStart = index;
    index++;
    let escaped = false;
    while (index < rawText.length) {
      const char = rawText[index++];
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') break;
    }
    const stringToken = rawText.slice(stringStart, index);
    output += stringToken;

    let cursor = index;
    while (/\s/.test(rawText[cursor] ?? '')) cursor++;
    if (rawText[cursor] !== ':') continue;
    let key: unknown;
    try {
      key = JSON.parse(stringToken);
    } catch {
      continue;
    }
    if (typeof key !== 'string' || !LOSSLESS_ID_FIELDS.has(key)) continue;

    output += rawText.slice(index, cursor + 1);
    cursor++;
    while (/\s/.test(rawText[cursor] ?? '')) output += rawText[cursor++];
    const numberStart = cursor;
    if (rawText[cursor] === '-') cursor++;
    while (/\d/.test(rawText[cursor] ?? '')) cursor++;
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === '-')) {
      output += `"${rawText.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  return JSON.parse(output);
}

function decodeReply<Schema extends z.ZodType>(label: string, rawText: string, schema: Schema): z.output<Schema> {
  const decoded = schema.safeParse(parseWeixinJson(rawText));
  if (decoded.success) return decoded.data;
  throw new Error(
    `WeChat ${label} reply has an unexpected shape: ${decoded.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
  );
}

function withTrailingSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}

export interface IlinkApiOptions {
  baseUrl?: string;
  token?: string;
  fetchImpl?: FetchLike;
}

export class IlinkApi {
  readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly fetchImpl: FetchLike;

  constructor(opts: IlinkApiOptions = {}) {
    this.baseUrl = opts.baseUrl?.trim() || DEFAULT_BASE_URL;
    this.token = opts.token?.trim() || undefined;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  get fetch(): FetchLike {
    return this.fetchImpl;
  }

  async post(
    endpoint: string,
    body: Record<string, unknown>,
    opts: { label: string; timeoutMs: number; signal?: AbortSignal; baseUrl?: string },
  ): Promise<string> {
    const url = new URL(endpoint, withTrailingSlash(opts.baseUrl ?? this.baseUrl));
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      AuthorizationType: 'ilink_bot_token',
      'X-WECHAT-UIN': randomWechatUin(),
      ...commonHeaders(),
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    return this.request(
      url,
      { method: 'POST', headers, body: JSON.stringify({ ...body, base_info: baseInfo() }) },
      opts,
    );
  }

  async get(endpoint: string, opts: { label: string; timeoutMs: number; signal?: AbortSignal; baseUrl?: string }) {
    const url = new URL(endpoint, withTrailingSlash(opts.baseUrl ?? this.baseUrl));
    return this.request(url, { method: 'GET', headers: commonHeaders() }, opts);
  }

  private async request(
    url: URL,
    init: RequestInit,
    opts: { label: string; timeoutMs: number; signal?: AbortSignal },
  ): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (opts.signal?.aborted) controller.abort();
    opts.signal?.addEventListener('abort', onExternalAbort, { once: true });
    try {
      const res = await this.fetchImpl(url.toString(), { ...init, signal: controller.signal });
      const text = await res.text();
      if (!res.ok) throw new WechatHttpError(opts.label, res.status, text);
      return text;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  async getUpdates(getUpdatesBuf: string, timeoutMs = DEFAULT_LONG_POLL_TIMEOUT_MS, signal?: AbortSignal) {
    try {
      const raw = await this.post(
        'ilink/bot/getupdates',
        { get_updates_buf: getUpdatesBuf },
        { label: 'getUpdates', timeoutMs, signal },
      );
      return decodeReply('getUpdates', raw, getUpdatesResp);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError' && !signal?.aborted) {
        return { ret: 0, msgs: [], get_updates_buf: getUpdatesBuf, clientTimedOut: true } satisfies GetUpdatesResp;
      }
      throw err;
    }
  }

  async getUploadUrl(req: GetUploadUrlReq): Promise<GetUploadUrlResp> {
    const raw = await this.post(
      'ilink/bot/getuploadurl',
      { ...req },
      {
        label: 'getUploadUrl',
        timeoutMs: DEFAULT_API_TIMEOUT_MS,
      },
    );
    const resp = decodeReply('getUploadUrl', raw, getUploadUrlResp);
    if (isApiFailure(resp)) throw new WechatApiError('getUploadUrl', resp);
    return resp;
  }

  async sendMessage(msg: WeixinMessage): Promise<SendMessageResp> {
    const raw = await this.post(
      'ilink/bot/sendmessage',
      { msg },
      {
        label: 'sendMessage',
        timeoutMs: DEFAULT_API_TIMEOUT_MS,
      },
    );
    const resp = decodeReply('sendMessage', raw, sendMessageResp);
    if (isApiFailure(resp)) throw new WechatApiError('sendMessage', resp);
    return resp;
  }

  async notify(kind: 'start' | 'stop'): Promise<void> {
    await this.post(`ilink/bot/msg/notify${kind}`, {}, { label: `notify${kind}`, timeoutMs: DEFAULT_LIGHT_TIMEOUT_MS });
  }
}
