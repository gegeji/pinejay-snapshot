import type { ChannelCallback } from '../../shared/contracts/channel-callback.js';

export const REVIEW_CALLBACK_PREFIX = 'rv:';

export const RETIRED_DIGEST_BUTTON_TEXT = '会话复盘已下线，这里的建议不能再确认，也不会生效。';

export function createReviewCallback(): ChannelCallback {
  return {
    prefix: REVIEW_CALLBACK_PREFIX,
    handle: async (ctx) => {
      await ctx.toast(RETIRED_DIGEST_BUTTON_TEXT, true);
    },
  };
}
