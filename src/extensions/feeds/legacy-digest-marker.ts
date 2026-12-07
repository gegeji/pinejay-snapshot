import type { ChannelSendMethod } from '../../shared/contracts/host-hooks.js';

export const legacyDigestMarkerSendMethod: ChannelSendMethod = {
  name: 'legacy digest marker',
  channelTypes: ['telegram'],
  timeoutMs: null,
  handle(plan) {
    const content = plan.content;
    if (plan.method !== 'text' || content.feed_digest_body !== true || content.telegram_direct) return undefined;
    const { feed_digest_body: _marker, telegram_rich_blocks: blocks, ...rest } = content;
    return { ...plan, content: { ...rest, telegram_direct: Array.isArray(blocks) ? { blocks } : {} } };
  },
};
