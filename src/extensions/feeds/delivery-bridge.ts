import fs from 'node:fs';
import path from 'node:path';

import type { DeliveryActionContribution, DeliveryActionHandler } from '../../shared/contracts/delivery-action.js';
import { log } from '../../shared/log.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { getDb, hasTable } from '../../shared/db/connection.js';
import { getPrimaryLogicalChannelBinding } from '../../shared/db/logical-channels.js';
import { getMessagingGroupByPlatform } from '../../shared/db/messaging-groups.js';
import {
  createDestination,
  getDestinationByName,
  getDestinationByTarget,
  normalizeName,
} from '../../core/destinations/agent-destinations.js';
import { writeOutboundDirect } from '../../core/session/session-manager.js';
import { getFeedDb } from './db.js';
import { handleEmitDailyBriefing, handleRecordSilentBriefing, handleWriteFeedScore } from './delivery-handlers.js';
import { publishDigestPage } from './telegraph.js';
import type { TelegramDigestRichBlock } from './digest-render.js';
import { readingCallback } from '../../shared/util/reading-navigation.js';
import { assertFeedActionCaller, FEED_AGENT_GROUP_ID } from './caller.js';

export const FEED_LOGICAL_CHANNEL_ID = 'feed';

const DEFAULT_FEEDBACK_BUTTON_LIMIT = 12;
const FEED_CONFIG_PATH = path.join('groups', 'feed_intel', 'feed-config.yaml');

function resolveFeedbackButtonLimit(): number {
  try {
    const raw = fs.readFileSync(path.resolve(FEED_CONFIG_PATH), 'utf8');
    const m = /^feedbackButtonLimit:\s*([0-9]+)\s*(?:#.*)?$/m.exec(raw);
    if (m) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > 0) return n;
    }
  } catch {}
  return DEFAULT_FEEDBACK_BUTTON_LIMIT;
}

const writeFeedScore: DeliveryActionHandler = async (content, session, context) => {
  assertFeedActionCaller(session, 'write_feed_score');
  await handleWriteFeedScore(getFeedDb(), content, context.messageId);
};

const emitDailyBriefing: DeliveryActionHandler = async (content, session, context) => {
  assertFeedActionCaller(session, 'emit_daily_briefing');
  const feedbackButtonLimit = resolveFeedbackButtonLimit();
  await handleEmitDailyBriefing(
    getFeedDb(),
    content,
    {
      feedbackButtonLimit,
      publishTelegraph: (input) => publishDigestPage(getFeedDb(), input),
      sendMessage: async (text, items, briefingId, telegramRichBlocks) => {
        const target = resolveFeedDigestTarget();

        const isTelegram = target.channel_type === 'telegram';
        const readingRow = getFeedDb()
          .prepare('SELECT reading_id AS id FROM feed_briefings WHERE id=?')
          .get(briefingId) as { id: string } | undefined;
        const keyboard =
          isTelegram && readingRow
            ? [
                [
                  {
                    text: '目录',
                    callback_data: readingCallback(
                      readingRow.id,
                      items.length === 1 ? 'item' : 'directory',
                      items.length === 1 ? 1 : 0,
                    ),
                  },
                ],
              ]
            : null;

        const effectiveCap = Math.min(feedbackButtonLimit, FEEDBACK_INLINE_KEYBOARD_ITEM_LIMIT);
        if (keyboard && items.length > effectiveCap) {
          log.info('feed digest: items beyond button limit covered by reply fallback', {
            briefingId,
            itemCount: items.length,
            buttoned: effectiveCap,
            replyOnly: items.length - effectiveCap,
          });
        }

        const enqueue = (content: Record<string, unknown>, idPrefix: string): void => {
          writeOutboundDirect(session.agent_group_id, session.id, {
            id: newId(idPrefix),
            kind: 'chat',
            platformId: target.platform_id,
            channelType: target.channel_type,
            threadId: target.thread_id,
            content: JSON.stringify({
              ...content,
              reading_document_id: readingRow?.id,
              reading_platform_id: target.platform_id,
              reading_thread_id: target.thread_id,
            }),
          });
        };

        if (keyboard && shouldAttachFeedbackInlineKeyboard(text, items)) {
          enqueue(
            {
              text,
              inline_keyboard: keyboard,
              feed_briefing_id: briefingId,
              telegram_direct: { blocks: telegramRichBlocks satisfies TelegramDigestRichBlock[] },
            },
            'feed-digest',
          );
          return;
        }

        if (!keyboard) {
          enqueue({ text, feed_briefing_id: briefingId }, 'feed-digest');
          return;
        }

        const chunks = splitBodyForTelegram(text, TELEGRAM_KEYBOARD_TEXT_BUDGET);
        log.warn('feed digest spans multiple Telegram messages; split at group boundaries', {
          briefingId,
          chunks: chunks.length,
          textCodepoints: Array.from(text).length,
          itemCount: items.length,
        });
        chunks.forEach((chunk, index) => {
          enqueue(
            index === 0
              ? { text: chunk, inline_keyboard: keyboard, feed_briefing_id: briefingId, telegram_direct: {} }
              : { text: chunk, telegram_direct: {} },
            'feed-digest',
          );
        });
      },
    },
    context.messageId,
  );
};

export interface FeedbackInlineKeyboardItem {
  id: number;
  label: string | null;
}

const TELEGRAM_INLINE_KEYBOARD_BUTTON_BUDGET = 99;
const FEEDBACK_BUTTONS_PER_ITEM = 3;
const TELEGRAM_KEYBOARD_TEXT_BUDGET = 3800;

export const FEEDBACK_INLINE_KEYBOARD_ITEM_LIMIT = Math.floor(
  TELEGRAM_INLINE_KEYBOARD_BUTTON_BUDGET / FEEDBACK_BUTTONS_PER_ITEM,
);

const telegramLength = (text: string): number => text.length;

function shouldAttachFeedbackInlineKeyboard(text: string, items: FeedbackInlineKeyboardItem[]): boolean {
  return items.length > 0 && telegramLength(text) <= TELEGRAM_KEYBOARD_TEXT_BUDGET;
}

export function splitBodyForTelegram(text: string, limit: number): string[] {
  if (telegramLength(text) <= limit) return [text];

  const chunks: string[] = [];
  let buf = '';
  const flush = (): void => {
    if (buf) {
      chunks.push(buf);
      buf = '';
    }
  };

  for (const block of text.split('\n\n')) {
    if (telegramLength(block) > limit) {
      flush();
      for (const unit of splitDigestGroupIntoItems(block)) {
        const candidate = buf ? `${buf}\n${unit}` : unit;
        if (telegramLength(candidate) > limit && buf) {
          flush();
          buf = unit;
        } else {
          buf = candidate;
        }
      }
      continue;
    }
    const candidate = buf ? `${buf}\n\n${block}` : block;
    if (telegramLength(candidate) > limit && buf) {
      flush();
      buf = block;
    } else {
      buf = candidate;
    }
  }
  flush();
  return chunks;
}

function splitDigestGroupIntoItems(block: string): string[] {
  const units: string[] = [];
  let current = '';
  let currentHasNumberedItem = false;

  for (const line of block.split('\n')) {
    const startsItem = /^\d+\.\s/.test(line);
    if (startsItem && currentHasNumberedItem) {
      units.push(current);
      current = line;
      currentHasNumberedItem = true;
      continue;
    }
    current = current ? `${current}\n${line}` : line;
    if (startsItem) currentHasNumberedItem = true;
  }

  if (current) units.push(current);
  return units;
}

export function buildFeedbackInlineKeyboard(
  items: FeedbackInlineKeyboardItem[],
  briefingId: number,
  buttonLimit: number,
): { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } {
  const cap = Math.min(Math.max(buttonLimit, 0), FEEDBACK_INLINE_KEYBOARD_ITEM_LIMIT);
  return {
    inline_keyboard: items.slice(0, cap).map((item, index) => {
      const n = index + 1;
      return [
        { text: `${n} 👎`, callback_data: `fb:negative_source:${item.id}:${briefingId}` },
        { text: `${n} 🔇`, callback_data: `fb:negative_kind:${item.id}:${briefingId}` },
        { text: `${n} 🌟`, callback_data: `fb:positive:${item.id}:${briefingId}` },
      ];
    }),
  };
}

const recordSilentBriefing: DeliveryActionHandler = async (content, session, context) => {
  assertFeedActionCaller(session, 'record_silent_briefing');
  await handleRecordSilentBriefing(getFeedDb(), content, context.messageId);
};

export const feedDeliveryActionContribution = {
  componentId: 'feeds',
  actions: [
    { action: 'write_feed_score', handler: writeFeedScore },
    { action: 'emit_daily_briefing', handler: emitDailyBriefing },
    { action: 'record_silent_briefing', handler: recordSilentBriefing },
  ],
} satisfies DeliveryActionContribution;

export function resolveFeedDigestTarget(): {
  channel_type: string;
  platform_id: string;
  thread_id: string | null;
} {
  const binding = getPrimaryLogicalChannelBinding(FEED_LOGICAL_CHANNEL_ID);
  if (!binding) {
    throw new Error('feed logical channel primary binding is not configured');
  }

  const messagingGroup = getMessagingGroupByPlatform(binding.channel_type, binding.platform_id);
  if (!messagingGroup) {
    throw new Error(
      `feed logical channel points at unknown messaging group ${binding.channel_type}/${binding.platform_id}`,
    );
  }

  ensureChannelDestination(FEED_AGENT_GROUP_ID, messagingGroup.id, messagingGroup.name);
  return {
    channel_type: binding.channel_type,
    platform_id: binding.platform_id,
    thread_id: binding.thread_id,
  };
}

function ensureChannelDestination(
  agentGroupId: string,
  messagingGroupId: string,
  messagingGroupName: string | null,
): void {
  if (!hasTable(getDb(), 'agent_destinations')) return;
  if (getDestinationByTarget(agentGroupId, 'channel', messagingGroupId)) return;

  const base = normalizeName(messagingGroupName || FEED_LOGICAL_CHANNEL_ID);
  let localName = base;
  let suffix = 2;
  while (getDestinationByName(agentGroupId, localName)) {
    localName = `${base}-${suffix}`;
    suffix++;
  }

  createDestination({
    agent_group_id: agentGroupId,
    local_name: localName,
    target_type: 'channel',
    target_id: messagingGroupId,
    created_at: new Date().toISOString(),
  });
}
