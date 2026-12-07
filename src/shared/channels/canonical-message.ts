export type AttachmentStatus = 'pending_download' | 'available' | 'unavailable';

export interface CanonicalAttachment {
  type: string;
  status: AttachmentStatus;
  name?: string;
  data?: string;
  local_path?: string;
  mime_type?: string;
  size?: number;
  width?: number;
  height?: number;
  reason?: string;
}

export type CanonicalReply =
  | {
      status: 'resolved';
      platform_message_id: string;
      sender: string | null;
      text: string | null;
      source: 'raw' | 'cache';
    }
  | {
      status: 'topic_root';
      platform_message_id: string | null;
      sender: string | null;
      text: null;
      reason: string;
    }
  | {
      status: 'unresolved';
      platform_message_id: string | null;
      sender: string | null;
      text: string | null;
      reason: string;
    };

export interface PrefetchedLinkHint {
  url: string;
  title?: string;
  source: 'jina' | 'wechat_ua' | 'x_browser';
  size_bytes: number;
  hash: string;
}

export interface CanonicalInboundEnvelope {
  schema: 'nanoclaw.inbound.v1';
  platform: {
    channel_type: string;
    platform_id: string;
    thread_id: string | null;
    message_id: string;
    timestamp: string;
  };
  sender: { user_id: string | null; display_name: string | null; is_bot: boolean };
  text: string;
  origin?: string;
  reply?: CanonicalReply;
  attachments: CanonicalAttachment[];
  prefetched_urls?: PrefetchedLinkHint[];
  diagnostics: string[];
}

export interface BuildCanonicalInboundEnvelopeInput {
  channelType: string;
  platformId: string;
  threadId?: string | null;
  messageId: string;
  timestamp: string;
  sender: {
    userId?: string | null;
    user_id?: string | null;
    displayName?: string | null;
    display_name?: string | null;
    isBot?: boolean;
    is_bot?: boolean;
  };
  text: string;
  reply?: Record<string, unknown> | CanonicalReply;
  attachments?: Array<Record<string, unknown>>;
  diagnostics?: string[];
}

const ATTACHMENT_STATUSES = new Set<AttachmentStatus>(['pending_download', 'available', 'unavailable']);
const REPLY_STATUSES = new Set(['resolved', 'topic_root', 'unresolved']);

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isStringOrNull(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

function isOptionalString(record: Record<string, unknown>, key: string): boolean {
  return !(key in record) || typeof record[key] === 'string';
}

function isOptionalFiniteNumber(record: Record<string, unknown>, key: string): boolean {
  return !(key in record) || (typeof record[key] === 'number' && Number.isFinite(record[key]));
}

export function normalizeAttachment(input: Record<string, unknown>): CanonicalAttachment {
  const status = ATTACHMENT_STATUSES.has(input.status as AttachmentStatus)
    ? (input.status as AttachmentStatus)
    : 'unavailable';

  const attachment: CanonicalAttachment = {
    type: optionalString(input.type) ?? 'file',
    status,
  };

  const name = optionalString(input.name) ?? optionalString(input.filename);
  const data = optionalString(input.data);
  const localPath = optionalString(input.local_path) ?? optionalString(input.localPath);
  const mimeType = optionalString(input.mime_type) ?? optionalString(input.mimeType);
  const size = optionalNumber(input.size);
  const width = optionalNumber(input.width);
  const height = optionalNumber(input.height);
  const reason = optionalString(input.reason);

  if (name) attachment.name = name;
  if (data) attachment.data = data;
  if (localPath) attachment.local_path = localPath;
  if (mimeType) attachment.mime_type = mimeType;
  if (size !== undefined) attachment.size = size;
  if (width !== undefined) attachment.width = width;
  if (height !== undefined) attachment.height = height;
  if (reason) attachment.reason = reason;

  return attachment;
}

function normalizeReply(input: Record<string, unknown> | CanonicalReply | undefined): CanonicalReply | undefined {
  if (!input) return undefined;

  const record = input as Record<string, unknown>;
  if (!REPLY_STATUSES.has(record.status as string)) return undefined;

  const status = record.status as CanonicalReply['status'];
  const platformMessageId = nullableString(record.platform_message_id ?? record.platformMessageId);
  const sender = nullableString(record.sender);

  if (status === 'resolved') {
    const resolvedPlatformMessageId = nonEmptyString(platformMessageId);
    if (!resolvedPlatformMessageId) {
      return {
        status: 'unresolved',
        platform_message_id: null,
        sender,
        text: nullableString(record.text),
        reason: 'resolved reply missing platform message id',
      };
    }

    const source = record.source === 'cache' ? 'cache' : 'raw';
    return {
      status,
      platform_message_id: resolvedPlatformMessageId,
      sender,
      text: nullableString(record.text),
      source,
    };
  }

  if (status === 'topic_root') {
    return {
      status,
      platform_message_id: platformMessageId,
      sender,
      text: null,
      reason: optionalString(record.reason) ?? 'topic root',
    };
  }

  return {
    status,
    platform_message_id: platformMessageId,
    sender,
    text: nullableString(record.text),
    reason: optionalString(record.reason) ?? 'reply context unavailable',
  };
}

export function buildCanonicalInboundEnvelope(input: BuildCanonicalInboundEnvelopeInput): CanonicalInboundEnvelope {
  const reply = normalizeReply(input.reply);
  const sender = input.sender ?? {};

  return {
    schema: 'nanoclaw.inbound.v1',
    platform: {
      channel_type: input.channelType,
      platform_id: input.platformId,
      thread_id: input.threadId ?? null,
      message_id: input.messageId,
      timestamp: input.timestamp,
    },
    sender: {
      user_id: sender.user_id ?? sender.userId ?? null,
      display_name: sender.display_name ?? sender.displayName ?? null,
      is_bot: sender.is_bot ?? sender.isBot ?? false,
    },
    text: input.text,
    ...(reply ? { reply } : {}),
    attachments: (input.attachments ?? []).map(normalizeAttachment),
    diagnostics: input.diagnostics ?? [],
  };
}

export function isCanonicalInboundEnvelope(value: unknown): value is CanonicalInboundEnvelope {
  if (typeof value !== 'object' || value === null) return false;

  const record = value as Record<string, unknown>;
  if (record.schema !== 'nanoclaw.inbound.v1') return false;

  const platform = record.platform;
  if (typeof platform !== 'object' || platform === null) return false;
  const platformRecord = platform as Record<string, unknown>;
  if (typeof platformRecord.channel_type !== 'string') return false;
  if (typeof platformRecord.platform_id !== 'string') return false;
  if (typeof platformRecord.message_id !== 'string') return false;
  if (typeof platformRecord.timestamp !== 'string') return false;
  if (platformRecord.thread_id !== null && typeof platformRecord.thread_id !== 'string') return false;

  const sender = record.sender;
  if (typeof sender !== 'object' || sender === null) return false;
  const senderRecord = sender as Record<string, unknown>;
  if (senderRecord.user_id !== null && typeof senderRecord.user_id !== 'string') return false;
  if (senderRecord.display_name !== null && typeof senderRecord.display_name !== 'string') return false;
  if (typeof senderRecord.is_bot !== 'boolean') return false;

  if (typeof record.text !== 'string') return false;
  if (!Array.isArray(record.attachments) || !record.attachments.every(isCanonicalAttachmentLike)) return false;
  if (!Array.isArray(record.diagnostics) || !record.diagnostics.every((item) => typeof item === 'string')) return false;
  if ('reply' in record && !isCanonicalReplyLike(record.reply)) return false;
  if ('prefetched_urls' in record && !isCanonicalPrefetchedUrlsLike(record.prefetched_urls)) return false;

  return true;
}

function isCanonicalAttachmentLike(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;

  return (
    typeof record.type === 'string' &&
    ATTACHMENT_STATUSES.has(record.status as AttachmentStatus) &&
    isOptionalString(record, 'name') &&
    isOptionalString(record, 'data') &&
    isOptionalString(record, 'local_path') &&
    isOptionalString(record, 'mime_type') &&
    isOptionalString(record, 'reason') &&
    isOptionalFiniteNumber(record, 'size') &&
    isOptionalFiniteNumber(record, 'width') &&
    isOptionalFiniteNumber(record, 'height')
  );
}

function isCanonicalReplyLike(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;

  if (record.status === 'resolved') {
    return (
      typeof record.platform_message_id === 'string' &&
      record.platform_message_id.length > 0 &&
      isStringOrNull(record.sender) &&
      isStringOrNull(record.text) &&
      (record.source === 'raw' || record.source === 'cache')
    );
  }

  if (record.status === 'topic_root') {
    return (
      isStringOrNull(record.platform_message_id) &&
      isStringOrNull(record.sender) &&
      record.text === null &&
      typeof record.reason === 'string'
    );
  }

  if (record.status === 'unresolved') {
    return (
      isStringOrNull(record.platform_message_id) &&
      isStringOrNull(record.sender) &&
      isStringOrNull(record.text) &&
      typeof record.reason === 'string'
    );
  }

  return false;
}

const PREFETCH_SOURCES = new Set(['jina', 'wechat_ua', 'x_browser']);

function isCanonicalPrefetchedUrlsLike(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every((item) => {
    if (typeof item !== 'object' || item === null) return false;
    const r = item as Record<string, unknown>;
    return (
      typeof r.url === 'string' &&
      PREFETCH_SOURCES.has(r.source as string) &&
      typeof r.size_bytes === 'number' &&
      typeof r.hash === 'string' &&
      (!('title' in r) || typeof r.title === 'string')
    );
  });
}
