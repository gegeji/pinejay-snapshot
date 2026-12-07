import type Database from 'better-sqlite3';

import type { ChannelCallback, ChannelCallbackContext } from '../../shared/contracts/channel-callback.js';
import { getFeedDb } from '../feeds/db.js';
import { applyFeedReadingControl, addFeedReadingControls } from '../feeds/reading-feedback.js';
import { readBoundDocument, saveReadingPosition } from '../feeds/reading-store.js';
import {
  formatReadingText,
  moveReadingPosition,
  parseReadingCallback,
  renderReading,
} from '../../shared/util/reading-navigation.js';
import { applyEmailReadingControl, addEmailReadingControls } from './reading-reminders.js';
import { readBoundEmailDocument, saveEmailReadingPosition } from './reading-store.js';

async function handleReadingCallback(ctx: ChannelCallbackContext, feedDb: () => Database.Database): Promise<void> {
  const parsed = parseReadingCallback(ctx.callback.data);
  if (!parsed || !(await ctx.authorize('reading callback access rejected'))) return;
  const db = feedDb();
  const platformId = `telegram:${ctx.callback.message.chat.id}`;
  const messageId = String(ctx.callback.message.message_id);
  const email = parsed.documentId.startsWith('erd');
  const bound = (email ? readBoundEmailDocument : readBoundDocument)(
    db,
    parsed.documentId,
    platformId,
    messageId,
    ctx.callback.message.message_thread_id === undefined ? null : String(ctx.callback.message.message_thread_id),
  );
  if (!bound) {
    await ctx.toast('此按钮不属于当前消息');
    return;
  }
  if (!ctx.editMessageText) {
    await ctx.toast('当前无法更新阅读位置');
    return;
  }
  const userId = ctx.senderUserId;
  let position = moveReadingPosition(bound.document, bound.position, parsed.action, parsed.target);
  position = (email ? applyEmailReadingControl : applyFeedReadingControl)(
    db,
    bound.document,
    position,
    userId,
    parsed.action,
    parsed.target,
  );
  const rendered = renderReading(bound.document, position);
  (email ? addEmailReadingControls : addFeedReadingControls)(db, bound.document, position, userId, rendered);
  await ctx.editMessageText({
    chat_id: ctx.callback.message.chat.id,
    message_id: ctx.callback.message.message_id,
    text: formatReadingText(rendered.text, 'plain'),
    rich_html: formatReadingText(rendered.text, 'html'),
    markdown_v2: formatReadingText(rendered.text, 'markdownV2'),
    reply_markup: { inline_keyboard: rendered.keyboard },
  });
  (email ? saveEmailReadingPosition : saveReadingPosition)(db, platformId, messageId, position);
  await ctx.toast(parsed.action === 'collapse' ? '已收起' : '');
}

export function createReadingCallback(feedDb: () => Database.Database = getFeedDb): ChannelCallback {
  return { prefix: 'rr:', handle: (ctx) => handleReadingCallback(ctx, feedDb) };
}

export const readingCallback: ChannelCallback = createReadingCallback();
