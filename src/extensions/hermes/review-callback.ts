import type { ChannelCallback, ChannelCallbackContext } from '../../shared/contracts/channel-callback.js';
import { log } from '../../shared/log.js';
import { decideReviewItem, getReviewItem, type ReviewDecision } from './review-ledger.js';
import { REVIEW_CALLBACK_PREFIX, reviewKeyboard } from './review-publish.js';

const DECISIONS: Readonly<Record<string, ReviewDecision>> = { u: 'useful', w: 'wrong', f: 'fixed', d: 'dismissed' };
const DECISION_LABELS: Readonly<Record<ReviewDecision, string>> = {
  useful: '✓ 有用',
  wrong: '✗ 不对',
  fixed: '✓ 已处理',
  dismissed: '已忽略',
};
const REOPEN = 'r';

export function parseReviewCallback(data: string): { id: string; action: string } | null {
  const match = /^hv:(hr-[a-z0-9-]{4,40}):([uwfdr])$/.exec(data);
  return match ? { id: match[1], action: match[2] } : null;
}

async function handle(ctx: ChannelCallbackContext, now: () => Date): Promise<void> {
  const parsed = parseReviewCallback(ctx.callback.data);
  if (!parsed) return;
  const identity = await ctx.authorize('hermes-review');
  if (!identity) return;
  const item = getReviewItem(parsed.id);
  if (!item) {
    await ctx.toast('⚠ 找不到这条回顾');
    return;
  }
  if (parsed.action === REOPEN) {
    await ctx.replaceKeyboard({ inline_keyboard: reviewKeyboard(item.id) }, '可以重新选择');
    return;
  }
  const decision = DECISIONS[parsed.action];
  if (!decideReviewItem(item.id, decision, identity.senderUserId, now())) {
    await ctx.toast('⚠ 这条回顾不能再回答');
    return;
  }
  log.info('hermes review answered', { id: item.id, patternKey: item.patternKey, decision });
  await ctx.replaceKeyboard(
    {
      inline_keyboard: [
        [{ text: DECISION_LABELS[decision], callback_data: `${REVIEW_CALLBACK_PREFIX}${item.id}:${REOPEN}` }],
      ],
    },
    DECISION_LABELS[decision],
  );
}

export function createHermesReviewCallback(now: () => Date = () => new Date()): ChannelCallback {
  return { prefix: REVIEW_CALLBACK_PREFIX, handle: (ctx) => handle(ctx, now) };
}
