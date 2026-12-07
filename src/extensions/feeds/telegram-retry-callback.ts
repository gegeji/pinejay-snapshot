import type Database from 'better-sqlite3';

import type { ChannelCallback, ChannelCallbackContext } from '../../shared/contracts/channel-callback.js';
import { capabilityUnavailableMessage } from '../../shared/contracts/shared/capabilities.js';
import { log } from '../../shared/log.js';
import { getFeedDb } from './db.js';
import { deadSourceRetryKeyboard } from './dead-alert.js';
import { resolveFeedDigestTarget } from './delivery-bridge.js';
import { tickFetchers } from './orchestrator.js';

export interface FeedRetryCallbackDeps {
  resolveTarget?: () => ReturnType<typeof resolveFeedDigestTarget>;
  tick?: typeof tickFetchers;
  feedDb?: () => Database.Database;
}

async function handleFeedRetryCallback(ctx: ChannelCallbackContext, deps: FeedRetryCallbackDeps): Promise<void> {
  const match = /^fr:([1-9]\d*)$/.exec(ctx.callback.data);
  if (!match) return;
  const sourceId = Number(match[1]);
  if (!Number.isSafeInteger(sourceId)) return;

  if (!ctx.isInstallOwner()) {
    await ctx.toast('⚠ 只有所有者可以重试');
    return;
  }
  try {
    const target = (deps.resolveTarget ?? (() => resolveFeedDigestTarget()))();
    const topicId = ctx.callback.message.message_thread_id;
    const callbackThreadId = `${target.platform_id}${topicId === undefined ? '' : `:${topicId}`}`;
    const matchesThread =
      target.thread_id === null
        ? topicId === undefined
        : target.thread_id === callbackThreadId || target.thread_id === String(topicId);
    if (
      target.channel_type !== 'telegram' ||
      target.platform_id !== `telegram:${ctx.callback.message.chat.id}` ||
      !matchesThread
    ) {
      await ctx.toast('⚠ 此按钮不属于当前 Feed 频道');
      return;
    }
  } catch {
    await ctx.toast('⚠ Feed 频道配置不可用');
    return;
  }
  if (!ctx.editMessageText) {
    await ctx.toast('⚠ 当前无法更新重试结果');
    return;
  }

  let started = false;
  try {
    const result = await (deps.tick ?? tickFetchers)((deps.feedDb ?? getFeedDb)(), {
      manualRetry: {
        sourceId,
        onStart: async () => {
          started = true;
          await ctx.toast('已受理，正在重试');
        },
        onFinish: (result) => showFeedRetryResult(ctx, (deps.feedDb ?? getFeedDb)(), sourceId, result),
      },
    });
    if (!started) {
      const messages = {
        ok: '该源已恢复，无需重试',
        busy: '正在抓取，请勿重复点击',
        unavailable: '该源没有可重试的失败记录',
        disabled: '该源已停用或删除',
        offline: '当前网络不可用，请稍后重试',
        failed: '重试失败',
        'capability-unavailable': capabilityUnavailableMessage('x_scrape'),
      };
      await ctx.toast(result ? messages[result] : '未执行重试');
      return;
    }
  } catch (err) {
    log.warn('Feed retry callback failed', { sourceId, err });
    if (!started) await ctx.toast('⚠ 重试未执行，请稍后再试');
  }
}

async function showFeedRetryResult(
  ctx: ChannelCallbackContext,
  db: Database.Database,
  sourceId: number,
  result: 'ok' | 'failed',
): Promise<void> {
  const state = db
    .prepare(
      `SELECT s.display_name, s.identifier, s.enabled,
      f.last_fetch_status, f.last_fetch_error, f.last_fetch_at
      FROM feed_sources s JOIN feed_state f ON f.source_id=s.id WHERE s.id=?`,
    )
    .get(sourceId) as
    | {
        display_name: string | null;
        identifier: string;
        enabled: number;
        last_fetch_status: string;
        last_fetch_error: string | null;
        last_fetch_at: string | null;
      }
    | undefined;
  const recovered = result === 'ok' && state?.last_fetch_status === 'ok';
  const name = state?.display_name?.trim() || state?.identifier || `源 ${sourceId}`;
  await ctx.editMessageText!({
    chat_id: ctx.callback.message.chat.id,
    message_id: ctx.callback.message.message_id,
    text: recovered
      ? `✓ Feed 源已恢复\n${name}\n本次抓取成功，已恢复自动更新。`
      : `⚠️ Feed 重试未成功\n${name}\n${state?.last_fetch_error?.slice(0, 240) || '未取得成功的抓取记录'}\n${state?.enabled ? '系统将按退避计划自动重试。' : '该源已停用。'}`,
    reply_markup: {
      inline_keyboard: !recovered && state?.enabled ? deadSourceRetryKeyboard(sourceId) : [],
    },
  });
}

export function createFeedRetryCallback(deps: FeedRetryCallbackDeps = {}): ChannelCallback {
  return { prefix: 'fr:', handle: (ctx) => handleFeedRetryCallback(ctx, deps) };
}
