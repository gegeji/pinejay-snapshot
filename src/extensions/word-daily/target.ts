import type { ChannelRoute, HostSessionCapabilities } from '../../shared/contracts/host-capabilities.js';
import { getLogicalChannel, getPrimaryLogicalChannelBinding } from '../../shared/db/logical-channels.js';
import { getMessagingGroupByPlatform } from '../../shared/db/messaging-groups.js';

export interface WordDailyTarget {
  agentGroupId: string;
  sessionId: string;
  route: ChannelRoute;
}

export type WordDailyTargetFailure = 'no-channel' | 'no-binding' | 'no-messaging-group';

export function resolveWordDailyTarget(
  targetChannelId: string,
  sessions: Pick<HostSessionCapabilities, 'resolve'>,
): { ok: true; target: WordDailyTarget } | { ok: false; reason: WordDailyTargetFailure } {
  const channel = getLogicalChannel(targetChannelId);
  if (!channel) return { ok: false, reason: 'no-channel' };
  const binding = getPrimaryLogicalChannelBinding(targetChannelId);
  if (!binding) return { ok: false, reason: 'no-binding' };
  const messagingGroup = getMessagingGroupByPlatform(binding.channel_type, binding.platform_id);
  if (!messagingGroup) return { ok: false, reason: 'no-messaging-group' };
  const { sessionId } = sessions.resolve(channel.agent_group_id, {
    kind: 'logical-channel',
    logicalChannelId: channel.id,
    messagingGroupId: messagingGroup.id,
    threadId: binding.thread_id,
  });
  return {
    ok: true,
    target: {
      agentGroupId: channel.agent_group_id,
      sessionId,
      route: { platformId: binding.platform_id, channelType: binding.channel_type, threadId: binding.thread_id },
    },
  };
}
