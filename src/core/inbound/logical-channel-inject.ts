import type { InboundEvent } from '../../shared/channels/adapter.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getLogicalChannel, getPrimaryLogicalChannelBinding } from '../../shared/db/logical-channels.js';
import { getMessagingGroupByPlatform } from '../../shared/db/messaging-groups.js';
import { log } from '../../shared/log.js';
import { canAccessAgentGroup } from '../permissions/access.js';
import { maybeAutoUnarchiveOnInbound, wakeWithTrace, writeCanonicalSessionMessage } from '../router.js';
import { resolveLogicalChannelSession } from '../session/session-manager.js';

export interface LogicalChannelInboundInput {
  agentGroupId: string;
  logicalChannelId: string;
  actorUserId: string;
  text: string;
  origin: string;
  requestId: string;
}

export type LogicalChannelInboundResult =
  | {
      status: 'accepted';
      messageId: string;
      sessionId: string;
      created: boolean;
      route: { channelType: string; platformId: string; threadId: string | null };
    }
  | { status: 'no_channel' | 'no_binding' | 'forbidden' };

export async function injectLogicalChannelInbound(
  input: LogicalChannelInboundInput,
): Promise<LogicalChannelInboundResult> {
  const logicalChannel = getLogicalChannel(input.logicalChannelId);
  if (!logicalChannel || logicalChannel.agent_group_id !== input.agentGroupId) return { status: 'no_channel' };
  const agentGroup = getAgentGroup(input.agentGroupId);
  if (!agentGroup) return { status: 'no_channel' };
  if (!canAccessAgentGroup(input.actorUserId, agentGroup.id).allowed) return { status: 'forbidden' };
  const binding = getPrimaryLogicalChannelBinding(logicalChannel.id);
  const mg = binding ? getMessagingGroupByPlatform(binding.channel_type, binding.platform_id) : undefined;
  if (!binding || !mg || mg.disabled_at) return { status: 'no_binding' };

  maybeAutoUnarchiveOnInbound(agentGroup);
  const { session } = resolveLogicalChannelSession(agentGroup.id, logicalChannel.id, mg.id, binding.thread_id, {
    keepReplyTarget: true,
  });
  const route = { channelType: binding.channel_type, platformId: binding.platform_id, threadId: binding.thread_id };
  const event: InboundEvent = {
    ...route,
    message: {
      id: input.requestId,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      isMention: true,
      content: JSON.stringify({ text: input.text, sender: 'Owner (web)', senderId: input.actorUserId }),
    },
  };
  const messageId = `${input.requestId}:${agentGroup.id}`;
  const created = await writeCanonicalSessionMessage({
    agentGroupId: session.agent_group_id,
    sessionId: session.id,
    messageId,
    event,
    userId: input.actorUserId,
    deliveryAddr: route,
    trigger: 1,
    origin: input.origin,
  });
  const accepted = { status: 'accepted' as const, messageId, sessionId: session.id, created, route };
  if (!created) return accepted;

  log.info('Message injected into logical channel', {
    sessionId: session.id,
    logicalChannelId: logicalChannel.id,
    agentGroup: agentGroup.id,
    origin: input.origin,
  });
  await wakeWithTrace(session, event, { messageId, turnText: () => input.text }, 'injectLogicalChannelInbound');
  return accepted;
}
