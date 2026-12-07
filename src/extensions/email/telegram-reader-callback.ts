import type Database from 'better-sqlite3';

import type { ChannelCallback, ChannelCallbackContext } from '../../shared/contracts/channel-callback.js';
import { getFeedDb } from '../feeds/db.js';
import { log } from '../../shared/log.js';
import {
  buildEmailDigestReaderKeyboard,
  parseEmailReaderCallbackData,
  readEmailDigestReader,
  renderEmailDigestReaderPage,
} from './telegram-reader.js';

async function handleEmailReaderCallback(ctx: ChannelCallbackContext, feedDb: () => Database.Database): Promise<void> {
  const parsed = parseEmailReaderCallbackData(ctx.callback.data);
  if (!parsed) return;

  if (!(await ctx.authorize('telegram-callback rejected unauthenticated email reader callback'))) {
    return;
  }

  if (parsed.page === 'close') {
    await ctx.replaceKeyboard({ inline_keyboard: [[{ text: '重新打开', callback_data: `emr:${parsed.readerId}:0` }]] });
    await ctx.toast('已收起');
    return;
  }

  const reader = readEmailDigestReader(feedDb(), parsed.readerId);
  if (!reader) {
    await ctx.toast('⚠ 摘要已不可用', true);
    return;
  }
  if (!ctx.editMessageText) {
    await ctx.toast('⚠ 暂不支持翻页', true);
    return;
  }

  try {
    await ctx.editMessageText({
      chat_id: ctx.callback.message.chat.id,
      message_id: ctx.callback.message.message_id,
      text: renderEmailDigestReaderPage(reader, parsed.page),
      reply_markup: { inline_keyboard: buildEmailDigestReaderKeyboard(reader, parsed.page) },
    });
    await ctx.answerCallbackQuery({ callback_query_id: ctx.callback.id });
  } catch (err) {
    log.warn('telegram-callback edit email reader page failed', { err, readerId: parsed.readerId, page: parsed.page });
    await ctx.toast('⚠ 翻页失败', true);
  }
}

export function createEmailReaderCallback(feedDb: () => Database.Database = getFeedDb): ChannelCallback {
  return { prefix: 'emr:', handle: (ctx) => handleEmailReaderCallback(ctx, feedDb) };
}

export const emailReaderCallback: ChannelCallback = createEmailReaderCallback();
