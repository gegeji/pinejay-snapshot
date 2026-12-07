import type Database from 'better-sqlite3';

import type { DeliveryPolicyCompletionInput } from '../../shared/contracts/delivery-policy.js';
import { log } from '../../shared/log.js';
import { updateBriefingChannelMsgRef } from './queries.js';
import { bindReadingMessage } from './reading-store.js';

export function recordFeedMessageRefs(feedDb: () => Database.Database, input: DeliveryPolicyCompletionInput): void {
  const { message, attempt } = input;
  const sentId = attempt.finalPlatformMessageId;
  if (attempt.outcome !== 'accepted' || message.channel_type !== 'telegram' || !sentId) return;
  const content = message.content;
  if (typeof content.reading_document_id === 'string' && typeof content.reading_platform_id === 'string') {
    try {
      bindReadingMessage(
        feedDb(),
        content.reading_document_id,
        content.reading_platform_id,
        sentId.split(':').at(-1)!,
        typeof content.reading_thread_id === 'string' ? content.reading_thread_id.split(':').at(-1)! : null,
      );
    } catch (err) {
      log.warn('feed reading message binding failed', { err, documentId: content.reading_document_id });
    }
  }
  const briefingId = content.feed_briefing_id;
  if (typeof briefingId !== 'number' || !Number.isInteger(briefingId)) return;
  try {
    updateBriefingChannelMsgRef(feedDb(), briefingId, sentId);
  } catch (err) {
    log.warn('feed digest channel_msg_ref writeback failed', { err, briefingId });
  }
}
