import { randomBytes } from 'crypto';
import { EventEmitter } from 'events';
import path from 'path';

import { downloadMedia, parseAesKey, uploadMedia } from './cdn.js';
import { inboundMedia, messageText, sniffImageMime, type InboundMediaRef } from './inbound.js';
import {
  CDN_BASE_URL,
  IlinkApi,
  MessageItemType,
  MessageState,
  MessageType,
  SESSION_EXPIRED_ERRCODE,
  UploadMediaType,
  WechatApiError,
  isApiFailure,
  type FetchLike,
  type MessageItem,
  type WeixinMessage,
} from './protocol.js';

const SESSION_PAUSE_MS = 60 * 60 * 1000;
const RETRY_DELAY_MS = 2_000;
const BACKOFF_DELAY_MS = 30_000;
const MAX_CONSECUTIVE_FAILURES = 3;

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.webm']);

export interface WechatClientOptions {
  token: string;
  accountId: string;
  baseUrl?: string;
  cdnBaseUrl?: string;
  fetchImpl?: FetchLike;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface MonitorStorage {
  loadSyncBuf?: () => string | undefined | Promise<string | undefined>;
  saveSyncBuf?: (buf: string) => void | Promise<void>;
}

export interface OutboundMediaFile {
  data: Buffer;
  filename?: string;
}

export interface DownloadedMedia {
  data: Buffer;
  name: string;
  mimeType: string;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

function newClientId(): string {
  return `pinejay-${Date.now().toString(36)}-${randomBytes(6).toString('hex')}`;
}

export class WechatClient extends EventEmitter {
  readonly accountId: string;
  readonly api: IlinkApi;
  private readonly cdnBaseUrl: string;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly contextTokens = new Map<string, string>();
  private controller: AbortController | null = null;
  private sessionExpired = false;

  constructor(opts: WechatClientOptions) {
    super();
    this.accountId = opts.accountId;
    this.api = new IlinkApi({ baseUrl: opts.baseUrl, token: opts.token, fetchImpl: opts.fetchImpl });
    this.cdnBaseUrl = opts.cdnBaseUrl ?? CDN_BASE_URL;
    this.sleep = opts.sleep ?? abortableSleep;
  }

  static extractText(msg: WeixinMessage): string {
    return messageText(msg.item_list);
  }

  getContextToken(userId: string): string | undefined {
    return this.contextTokens.get(userId);
  }

  async start(storage: MonitorStorage = {}): Promise<void> {
    if (this.controller) throw new Error('WeChat monitor is already running');
    const controller = new AbortController();
    this.controller = controller;
    const { signal } = controller;
    let cursor = (await storage.loadSyncBuf?.()) ?? '';
    let timeoutMs: number | undefined;
    let failures = 0;
    void this.api.notify('start').catch((err) => this.emit('error', err));

    try {
      while (!signal.aborted) {
        try {
          const resp = await this.api.getUpdates(cursor, timeoutMs, signal);
          if (signal.aborted) break;
          if (resp.longpolling_timeout_ms && resp.longpolling_timeout_ms > 0) timeoutMs = resp.longpolling_timeout_ms;
          if (isApiFailure(resp)) {
            const error = new WechatApiError('getUpdates', resp);
            if (resp.ret === SESSION_EXPIRED_ERRCODE || resp.errcode === SESSION_EXPIRED_ERRCODE) {
              if (!this.sessionExpired) {
                this.sessionExpired = true;
                this.emit('sessionExpired', error);
              }
              failures = 0;
              await this.sleep(SESSION_PAUSE_MS, signal);
              continue;
            }
            throw error;
          }
          failures = 0;
          if (this.sessionExpired && !resp.clientTimedOut) {
            this.sessionExpired = false;
            this.emit('sessionRestored');
          }
          if (resp.get_updates_buf) {
            cursor = resp.get_updates_buf;
            await storage.saveSyncBuf?.(cursor);
          }
          for (const msg of resp.msgs ?? []) {
            if (msg.message_type === MessageType.USER && msg.from_user_id && msg.context_token) {
              this.contextTokens.set(msg.from_user_id, msg.context_token);
            }
            this.emit('message', msg);
          }
        } catch (err) {
          if (signal.aborted) break;
          failures += 1;
          this.emit('error', err);
          if (failures >= MAX_CONSECUTIVE_FAILURES) {
            failures = 0;
            await this.sleep(BACKOFF_DELAY_MS, signal);
          } else {
            await this.sleep(RETRY_DELAY_MS, signal);
          }
        }
      }
    } finally {
      if (this.controller === controller) this.controller = null;
    }
  }

  stop(): void {
    const controller = this.controller;
    if (!controller) return;
    controller.abort();
    void this.api.notify('stop').catch(() => undefined);
  }

  private async send(to: string, item: MessageItem, contextToken: string | undefined): Promise<string> {
    const clientId = newClientId();
    const resp = await this.api.sendMessage({
      from_user_id: '',
      to_user_id: to,
      client_id: clientId,
      message_type: MessageType.BOT,
      message_state: MessageState.FINISH,
      item_list: [item],
      context_token: contextToken ?? this.contextTokens.get(to),
    });
    return resp.message_id ?? clientId;
  }

  sendText(to: string, text: string, contextToken?: string): Promise<string> {
    return this.send(to, { type: MessageItemType.TEXT, text_item: { text } }, contextToken);
  }

  async sendMedia(to: string, file: OutboundMediaFile, contextToken?: string): Promise<string> {
    const ext = path.extname(file.filename ?? '').toLowerCase();
    const mediaType = IMAGE_EXTENSIONS.has(ext)
      ? UploadMediaType.IMAGE
      : VIDEO_EXTENSIONS.has(ext)
        ? UploadMediaType.VIDEO
        : UploadMediaType.FILE;
    const uploaded = await uploadMedia(this.api, { data: file.data, toUserId: to, mediaType }, this.cdnBaseUrl);
    const media = {
      encrypt_query_param: uploaded.downloadParam,
      aes_key: Buffer.from(uploaded.aeskey.toString('hex'), 'utf8').toString('base64'),
      encrypt_type: 1,
    };
    let item: MessageItem;
    if (mediaType === UploadMediaType.IMAGE) {
      item = { type: MessageItemType.IMAGE, image_item: { media, mid_size: uploaded.ciphertextSize } };
    } else if (mediaType === UploadMediaType.VIDEO) {
      item = { type: MessageItemType.VIDEO, video_item: { media, video_size: uploaded.ciphertextSize } };
    } else {
      item = {
        type: MessageItemType.FILE,
        file_item: { media, file_name: path.basename(file.filename || 'file'), len: String(uploaded.plaintextSize) },
      };
    }
    return this.send(to, item, contextToken);
  }

  async downloadInboundMedia(ref: InboundMediaRef): Promise<DownloadedMedia> {
    const fetchImpl = this.api.fetch;
    if (ref.kind === 'image') {
      const image = ref.item.image_item!;
      const hasKey = Boolean(image.aeskey || image.media?.aes_key);
      const key = hasKey ? parseAesKey({ hex: image.aeskey, base64: image.media?.aes_key }) : null;
      const data = await downloadMedia(fetchImpl, image.media!, key, this.cdnBaseUrl);
      const { mimeType, ext } = sniffImageMime(data);
      return { data, name: `image${ext}`, mimeType };
    }
    if (ref.kind === 'video') {
      const video = ref.item.video_item!;
      const data = await downloadMedia(
        fetchImpl,
        video.media!,
        parseAesKey({ base64: video.media?.aes_key }),
        this.cdnBaseUrl,
      );
      return { data, name: ref.name, mimeType: 'video/mp4' };
    }
    const file = ref.item.file_item!;
    const data = await downloadMedia(
      fetchImpl,
      file.media!,
      parseAesKey({ base64: file.media?.aes_key }),
      this.cdnBaseUrl,
    );
    return { data, name: ref.name, mimeType: 'application/octet-stream' };
  }

  static inboundMedia(msg: WeixinMessage): InboundMediaRef[] {
    return inboundMedia(msg.item_list);
  }
}
