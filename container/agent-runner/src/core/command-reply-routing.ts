import type { MessageInRow } from './db/messages-in.js';
import type { RoutingContext } from './formatter.js';

export function commandReplyRouting(msg: MessageInRow, batchOwner: RoutingContext): RoutingContext {
  if (!msg.platform_id || !msg.channel_type) {
    return { ...batchOwner, inReplyTo: msg.id };
  }
  return {
    platformId: msg.platform_id,
    channelType: msg.channel_type,
    threadId: msg.thread_id ?? null,
    inReplyTo: msg.id,
  };
}

export const _testOnly_commandReplyRouting = commandReplyRouting;
