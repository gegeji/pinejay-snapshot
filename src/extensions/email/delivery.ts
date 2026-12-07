import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import {
  formatReadingText,
  initialReadingPosition,
  readingBold,
  readingPlainValue,
  renderReading,
  type ReadingDocument,
} from '../../shared/util/reading-navigation.js';
import { createEmailReadingDocument, bindEmailReadingMessage } from './reading-store.js';
import { addEmailReadingControls } from './reading-reminders.js';

import { getDb } from '../../shared/db/connection.js';
import { upsertCachedMessage, type CachedMessage } from '../../shared/db/message-cache.js';
import { recordRuntimeEvent, type RecordRuntimeEventInput } from '../../shared/db/runtime-events.js';
import { getDeliveryAdapter } from '../../core/delivery/delivery.js';
import { log } from '../../shared/log.js';
import {
  buildEmailDigestReaderKeyboard,
  createEmailDigestReader,
  renderEmailDigestReaderPage,
} from './telegram-reader.js';

export interface EmailDeliveryBinding {
  channel_type: string;
  platform_id: string;
  thread_id: string | null;
}

interface EmailDeliveryAdapter {
  deliver(
    channelType: string,
    platformId: string,
    threadId: string | null,
    kind: string,
    content: string,
  ): Promise<string | undefined>;
}

export interface EmailDeliveryDeps {
  getBinding?: (logicalChannelId: string) => EmailDeliveryBinding | null;
  getAdapter?: () => EmailDeliveryAdapter | null;
  readerDb?: Database.Database;
  document?: ReadingDocument;
  updatePlatformMessageId?: string;
  notificationSourceIds?: number[];
  now?: () => string;
  cacheMessage?: (row: CachedMessage) => void;
  recordEvent?: (input: RecordRuntimeEventInput) => void;
}

export async function deliverEmailDigest(
  logicalChannelId: string,
  text: string,
  deps: EmailDeliveryDeps = {},
): Promise<string | undefined> {
  const binding = deps.getBinding ? deps.getBinding(logicalChannelId) : getPrimaryBinding(logicalChannelId);
  if (!binding) {
    throw new Error(`email logical channel is not bound: ${logicalChannelId}`);
  }

  const adapter = deps.getAdapter ? deps.getAdapter() : getDeliveryAdapter();
  if (!adapter) {
    throw new Error('email delivery adapter is not configured');
  }

  const content = buildDeliveryContent(logicalChannelId, binding, text, deps);
  if (deps.updatePlatformMessageId)
    Object.assign(content, { operation: 'edit', messageId: deps.updatePlatformMessageId });
  const deliveredId = await adapter.deliver(
    binding.channel_type,
    binding.platform_id,
    binding.thread_id,
    'chat',
    JSON.stringify(content),
  );
  const platformMsgId = deps.updatePlatformMessageId ?? deliveredId;
  if (platformMsgId && deps.readerDb && content.reading_document_id) {
    bindEmailReadingMessage(
      deps.readerDb,
      content.reading_document_id,
      binding.platform_id,
      platformMsgId.split(':').at(-1)!,
      binding.thread_id?.split(':').at(-1) ?? null,
      Boolean(deps.updatePlatformMessageId),
    );
  }

  if (platformMsgId) {
    recordDigestDelivered(logicalChannelId, binding, content.text, platformMsgId, deps);
  }

  return platformMsgId;
}

function digestMessageId(logicalChannelId: string): string {
  return `email-digest:${logicalChannelId}`;
}

function recordDigestDelivered(
  logicalChannelId: string,
  binding: EmailDeliveryBinding,
  text: string,
  platformMsgId: string,
  deps: EmailDeliveryDeps,
): void {
  const now = deps.now?.() ?? new Date().toISOString();
  const cacheMessage = deps.cacheMessage ?? upsertCachedMessage;
  const recordEvent = deps.recordEvent ?? recordRuntimeEvent;

  try {
    cacheMessage({
      channel_type: binding.channel_type,
      platform_id: binding.platform_id,
      thread_id: binding.thread_id,
      platform_message_id: platformMsgId,
      sender: 'Claw',
      text,
      direction: 'outbound',
      timestamp: now,
    });
  } catch (err) {
    log.warn('Failed to cache delivered email digest', {
      logicalChannelId,
      platformMsgId,
      err,
    });
  }

  recordEvent({
    severity: 'info',
    summary: 'Message delivered',
    detail: {
      kind: 'delivery.delivered',
      messageId: digestMessageId(logicalChannelId),
      channelType: binding.channel_type,
      latencyMs: 0,
      attempts: 1,
    },
  });

  log.info('Message delivered', {
    id: digestMessageId(logicalChannelId),
    channelType: binding.channel_type,
    platformId: binding.platform_id,
    platformMsgId,
  });
}

function buildDeliveryContent(
  logicalChannelId: string,
  binding: EmailDeliveryBinding,
  text: string,
  deps: EmailDeliveryDeps,
): {
  text: string;
  inline_keyboard?: Array<Array<{ text: string; callback_data: string }>>;
  reading_document_id?: string;
  reading_rich_html?: string;
  reading_markdown_v2?: string;
} {
  if (binding.channel_type !== 'telegram' || !deps.readerDb) {
    return {
      text: formatReadingText(
        deps.document && deps.notificationSourceIds
          ? renderNotificationProjection(deps.document, deps.notificationSourceIds)
          : deps.document && deps.updatePlatformMessageId
            ? [
                deps.document.title,
                deps.document.overview,
                ...deps.document.items.map((item) => `第 ${item.ordinal} 项 · ${item.title}\n${item.body}`),
              ].join('\n\n')
            : text,
        'plain',
      ),
    };
  }

  const reader =
    deps.document ??
    createEmailReadingDocument(deps.readerDb, {
      logicalChannelId,
      contentMd: text,
      sourceKey: createHash('sha256')
        .update(logicalChannelId + text)
        .digest('hex'),
    });
  const rendered = renderReading(reader, initialReadingPosition());
  addEmailReadingControls(deps.readerDb, reader, initialReadingPosition(), '', rendered);
  return {
    text: formatReadingText(rendered.text, 'plain'),
    inline_keyboard: rendered.keyboard,
    reading_document_id: reader.id,
    reading_rich_html: formatReadingText(rendered.text, 'html'),
    reading_markdown_v2: formatReadingText(rendered.text, 'markdownV2'),
  };
}
function renderNotificationProjection(reader: ReadingDocument, sourceIds: number[]): string {
  const selected = reader.items.filter((item) => sourceIds.includes(Number(item.id)));
  return [
    readingBold('邮件摘要 · 新整理'),
    ...selected.map(
      (item) =>
        `${readingBold(`第 ${item.ordinal} 项 · ${item.title}`)}\n${item.body
          .split('\n')
          .filter((line) => !readingPlainValue(line).startsWith('合并来源：'))
          .join('\n')}`,
    ),
  ].join('\n\n');
}

export function getPrimaryBinding(logicalChannelId: string): EmailDeliveryBinding | null {
  return (
    (getDb()
      .prepare(
        `SELECT channel_type, platform_id, thread_id
         FROM logical_channel_bindings
         WHERE logical_channel_id = ?
         ORDER BY role = 'primary' DESC, id ASC
         LIMIT 1`,
      )
      .get(logicalChannelId) as EmailDeliveryBinding | undefined) ?? null
  );
}
