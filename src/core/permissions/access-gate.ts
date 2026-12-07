import { getDb } from '../../shared/db/connection.js';
import { recordDroppedMessage } from '../../shared/db/dropped-messages.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import type { InboundEvent } from '../../shared/channels/adapter.js';
import { log } from '../../shared/log.js';
import { classifyExtensionFailure } from '../../shared/contracts/shared/failure.js';
import type { MessagingGroup, MessagingGroupAgent } from '../../shared/types.js';
import { canAccessAgentGroup } from './access.js';
import { requestSenderApproval } from './sender-approval.js';
import { assertUserRolesTablePresent } from './user-roles-presence.js';

export type AccessGateResult = { allowed: true } | { allowed: false; reason: string };

function safeParseContent(raw: string): { text?: string; sender?: string; senderId?: string } {
  try {
    return JSON.parse(raw);
  } catch {
    return { text: raw };
  }
}

function handleUnknownSender(
  mg: MessagingGroup,
  userId: string | null,
  agentGroupId: string,
  accessReason: string,
  event: InboundEvent,
): void {
  const parsed = safeParseContent(event.message.content);
  const senderName = parsed.sender ?? null;
  const dropRecord = {
    channel_type: event.channelType,
    platform_id: event.platformId,
    user_id: userId,
    sender_name: senderName,
    reason: `unknown_sender_${mg.unknown_sender_policy}`,
    messaging_group_id: mg.id,
    agent_group_id: agentGroupId,
  };

  if (mg.unknown_sender_policy === 'strict') {
    log.info('MESSAGE DROPPED — unknown sender (strict policy)', {
      messagingGroupId: mg.id,
      agentGroupId,
      userId,
      accessReason,
    });
    recordDroppedMessage(dropRecord);
    return;
  }

  if (mg.unknown_sender_policy === 'request_approval') {
    log.info('MESSAGE DROPPED — unknown sender (approval requested)', {
      messagingGroupId: mg.id,
      agentGroupId,
      userId,
      accessReason,
    });
    recordDroppedMessage(dropRecord);
    if (userId) {
      requestSenderApproval({
        messagingGroupId: mg.id,
        agentGroupId,
        senderIdentity: userId,
        senderName,
        event,
      }).catch((err) => log.error('Sender-approval flow threw', { err }));
    }
    return;
  }
}

export function accessGate(
  event: InboundEvent,
  userId: string | null,
  mg: MessagingGroup,
  agentGroupId: string,
): AccessGateResult {
  if (mg.unknown_sender_policy === 'public') {
    return { allowed: true };
  }

  if (!assertUserRolesTablePresent(getDb(), 'permissions.accessGate')) {
    handleUnknownSender(mg, userId, agentGroupId, 'permissions_table_missing', event);
    return { allowed: false, reason: 'permissions_table_missing' };
  }

  if (!userId) {
    handleUnknownSender(mg, null, agentGroupId, 'unknown_user', event);
    return { allowed: false, reason: 'unknown_user' };
  }

  const decision = canAccessAgentGroup(userId, agentGroupId);
  if (decision.allowed) {
    return { allowed: true };
  }

  handleUnknownSender(mg, userId, agentGroupId, decision.reason, event);
  return { allowed: false, reason: decision.reason };
}

export function senderScopeGate(
  _event: InboundEvent,
  userId: string | null,
  _mg: MessagingGroup,
  agent: MessagingGroupAgent,
): AccessGateResult {
  if (agent.sender_scope === 'all') return { allowed: true };
  if (!userId) return { allowed: false, reason: 'unknown_user_scope' };
  const decision = canAccessAgentGroup(userId, agent.agent_group_id);
  if (decision.allowed) return { allowed: true };
  return { allowed: false, reason: `sender_scope_${decision.reason}` };
}

function denyOnFailure(
  gate: 'accessGate' | 'senderScopeGate',
  event: InboundEvent,
  agentGroupId: string,
  err: unknown,
): AccessGateResult {
  log.error('Access gate threw — denying', { gate, agentGroupId, err });
  recordRuntimeEvent({
    severity: 'error',
    summary: `Access gate ${gate} failed`,
    agentGroupId,
    causationId: event.message.id,
    detail: {
      kind: 'routing.access-gate-failed',
      gate,
      failureClass: classifyExtensionFailure(err),
      error: err instanceof Error ? err.message : String(err),
    },
  });
  return { allowed: false, reason: 'access_gate_failed' };
}

export function checkAccess(
  event: InboundEvent,
  userId: string | null,
  mg: MessagingGroup,
  agentGroupId: string,
): AccessGateResult {
  try {
    return accessGate(event, userId, mg, agentGroupId);
  } catch (err) {
    return denyOnFailure('accessGate', event, agentGroupId, err);
  }
}

export function checkSenderScope(
  event: InboundEvent,
  userId: string | null,
  mg: MessagingGroup,
  agent: MessagingGroupAgent,
): AccessGateResult {
  try {
    return senderScopeGate(event, userId, mg, agent);
  } catch (err) {
    return denyOnFailure('senderScopeGate', event, agent.agent_group_id, err);
  }
}
