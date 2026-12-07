import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import type { InboundEvent } from '../../shared/channels/adapter.js';
import { log } from '../../shared/log.js';
import { isJsonObject, safeJsonParse } from '../../shared/util/safe-json.js';
import { getUser, upsertUser } from './db/users.js';

export function extractAndUpsertUser(event: InboundEvent): string | null {
  const parsed = safeJsonParse(event.message.content);
  if (parsed.err) {
    log.warn('extractAndUpsertUser: message content failed JSON.parse', {
      channelType: event.channelType,
      platformId: event.platformId,
      err: parsed.err,
    });
    recordRuntimeEvent({
      severity: 'warn',
      summary: 'inbound message content failed to parse',
      detail: {
        kind: 'observability.snapshot-parse-error',
        source: 'inbound',
        error: parsed.err.message,
      },
    });
    return null;
  }
  if (!isJsonObject(parsed.value)) return null;
  const content = parsed.value;

  const senderIdField = typeof content.senderId === 'string' ? content.senderId : undefined;
  const senderField = typeof content.sender === 'string' ? content.sender : undefined;
  const author = isJsonObject(content.author) ? content.author : undefined;
  const authorUserId = typeof author?.userId === 'string' ? author.userId : undefined;
  const senderName =
    (typeof content.senderName === 'string' ? content.senderName : undefined) ??
    (typeof author?.fullName === 'string' ? author.fullName : undefined) ??
    (typeof author?.userName === 'string' ? author.userName : undefined);

  const rawHandle = senderIdField ?? senderField ?? authorUserId;
  if (!rawHandle) return null;

  const userId = rawHandle.includes(':') ? rawHandle : `${event.channelType}:${rawHandle}`;
  if (!getUser(userId)) {
    upsertUser({
      id: userId,
      kind: event.channelType,
      display_name: senderName ?? null,
      created_at: new Date().toISOString(),
    });
  }
  return userId;
}
