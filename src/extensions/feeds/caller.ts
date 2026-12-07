import { assertDeliveryActionCaller } from '../../core/delivery/delivery-errors.js';

export const FEED_AGENT_GROUP_ID = 'feed_intel';

export function assertFeedActionCaller(session: { readonly agent_group_id: string }, action: string): void {
  assertDeliveryActionCaller(session, [FEED_AGENT_GROUP_ID], {
    action,
    reason: 'feed-action-caller-unauthorized',
    throwSite: `src/extensions/feeds/caller.ts:assertFeedActionCaller:${action}`,
  });
}
