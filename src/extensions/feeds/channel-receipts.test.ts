import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

import type { DeliveryPolicyCompletionInput } from '../../shared/contracts/delivery-policy.js';
import { recordFeedMessageRefs } from './channel-receipts.js';
import { applyMigrations } from './migrations/index.js';

function feedDb(): Database.Database {
  const db = new Database(':memory:');
  applyMigrations(db);
  db.prepare(
    `INSERT INTO feed_briefings (id, briefing_date, sent_at, content_md, item_count, exploration_count, silent)
     VALUES (7, '2026-05-14', '2026-05-14T09:00:00Z', '# digest', 1, 0, 0)`,
  ).run();
  return db;
}

function completion(
  channelType: string,
  outcome: DeliveryPolicyCompletionInput['attempt']['outcome'],
  content: Record<string, unknown>,
): DeliveryPolicyCompletionInput {
  return {
    message: {
      id: 'feed-digest-1',
      kind: 'chat',
      platform_id: 'telegram:-100200',
      channel_type: channelType,
      thread_id: 'telegram:-100200:9',
      in_reply_to: null,
      content,
    },
    session: {} as DeliveryPolicyCompletionInput['session'],
    state: undefined,
    attempt: {
      outcome,
      firstPlatformMessageId: 'telegram:-100200:41',
      finalPlatformMessageId: 'telegram:-100200:42',
      markDeliveredOnce: vi.fn(),
      sendFollowUp: vi.fn(),
    },
  };
}

const digestContent = {
  text: 'digest',
  feed_briefing_id: 7,
  reading_document_id: 'frd_1',
  reading_platform_id: 'telegram:-100200',
  reading_thread_id: 'telegram:-100200:9',
};

describe('recordFeedMessageRefs', () => {
  it('records the delivered Telegram message as the briefing ref and the reading message', () => {
    const db = feedDb();
    recordFeedMessageRefs(() => db, completion('telegram', 'accepted', digestContent));

    expect(db.prepare('SELECT channel_msg_ref FROM feed_briefings WHERE id = 7').get()).toEqual({
      channel_msg_ref: 'telegram:-100200:42',
    });
    expect(
      db.prepare('SELECT document_id, platform_id, message_id, thread_id FROM feed_reading_messages').all(),
    ).toEqual([{ document_id: 'frd_1', platform_id: 'telegram:-100200', message_id: '42', thread_id: '9' }]);
  });

  it('records nothing for other channels, captured or failed attempts', () => {
    const db = feedDb();
    recordFeedMessageRefs(() => db, completion('wechat', 'accepted', digestContent));
    recordFeedMessageRefs(() => db, completion('telegram', 'captured', digestContent));
    recordFeedMessageRefs(() => db, completion('telegram', 'retrying', digestContent));

    expect(db.prepare('SELECT channel_msg_ref FROM feed_briefings WHERE id = 7').get()).toEqual({
      channel_msg_ref: null,
    });
    expect(db.prepare('SELECT count(*) AS n FROM feed_reading_messages').get()).toEqual({ n: 0 });
  });

  it('keeps the delivery receipt when the feed database refuses the write', () => {
    const broken = () => {
      throw new Error('feed.db unavailable');
    };
    expect(() => recordFeedMessageRefs(broken, completion('telegram', 'accepted', digestContent))).not.toThrow();
  });
});
