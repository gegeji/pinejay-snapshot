import { getTopicTitle } from '../../shared/db/telegram-topic-titles.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { isJsonObject, safeJsonParse } from '../../shared/util/safe-json.js';
import {
  createLogicalChannelBinding,
  deleteLogicalChannelBindingForEndpoint,
  getLogicalChannel,
  getLogicalChannelBinding,
  logicalChannelHasDifferentTelegramTopicBinding,
} from '../../shared/db/logical-channels.js';
import { routeInbound } from '../../core/router.js';
import { isAuthorizedApprover, namespaceClicker } from '../../core/permissions/approver-auth.js';
import { addMember } from '../../core/permissions/db/agent-group-members.js';
import { extractAndUpsertUser } from '../../core/permissions/sender.js';
import type {
  ChannelRequestGateFn,
  LogicalChannelRequestGateFn,
  RouterPolicyContribution,
} from '../../shared/contracts/router-policy.js';
import type { InboundEvent } from '../../shared/channels/adapter.js';
import { trackInFlight } from '../../shared/inflight-registry.js';
import type {
  ResponseDisposition,
  ResponseHandlerContribution,
  ResponsePayload,
} from '../../shared/contracts/response-handler.js';
import { log } from '../../shared/log.js';
import type { BindingTemplate } from '../../shared/contracts/shared/logical-channel-binding-card.js';
import { topicTemplates } from './templates.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { channelRequestFacts, recordChannelRequestEvent, requestChannelApproval } from './channel-approval.js';
import { ignoreChannelRequest } from './channel-requests.js';
import { getPendingChannelApproval } from './pending-channel-approvals.js';
import {
  deletePendingLogicalChannelBinding,
  getPendingLogicalChannelBinding,
} from './pending-logical-channel-bindings.js';
import {
  decodeTemplateTarget,
  LOGICAL_CHANNEL_UNBIND_TARGET,
} from '../../shared/contracts/shared/logical-channel-binding-card.js';
import {
  LOGICAL_CHANNEL_REJECT_VALUE,
  requestLogicalChannelBindingApproval,
} from './logical-channel-binding-approval.js';

const logicalChannelRequestGate: LogicalChannelRequestGateFn = (mg, event, mode) =>
  requestLogicalChannelBindingApproval({ messagingGroupId: mg.id, event, mode });

function reportUnauthorizedBindingClick(
  row: { id: string; approver_user_id: string },
  clickerId: string | null,
  agentGroupId: string | null,
  logicalChannelId: string | null,
): void {
  log.warn('Logical-channel binding click rejected — unauthorized clicker', {
    pendingId: row.id,
    clickerId,
    expectedApprover: row.approver_user_id,
    logicalChannelId,
  });
  recordRuntimeEvent({
    severity: 'warn',
    summary: 'Unauthorized approval clicker (logical-channel binding)',
    agentGroupId,
    detail: {
      kind: 'security.unauthorized-clicker',
      approvalId: row.id,
      clickerId: clickerId ?? 'unknown',
      expectedApprover: row.approver_user_id,
    },
  });
}

async function handleLogicalChannelBindingResponse(payload: ResponsePayload): Promise<ResponseDisposition> {
  const row = getPendingLogicalChannelBinding(payload.questionId);
  if (!row) return 'unclaimed';

  const clickerId = namespaceClicker(payload.channelType, payload.userId);

  if (payload.value === LOGICAL_CHANNEL_REJECT_VALUE) {
    const existingBinding = getLogicalChannelBinding(row.channel_type, row.platform_id, row.thread_id);
    const boundChannel = existingBinding ? getLogicalChannel(existingBinding.logical_channel_id) : undefined;
    if (!isAuthorizedApprover(clickerId, row.approver_user_id, boundChannel ? boundChannel.agent_group_id : null)) {
      reportUnauthorizedBindingClick(row, clickerId, boundChannel?.agent_group_id ?? null, boundChannel?.id ?? null);
      return 'claimed-without-ack';
    }
    deletePendingLogicalChannelBinding(row.id);
    log.info('Logical-channel binding ignored', {
      pendingId: row.id,
      channelType: row.channel_type,
      platformId: row.platform_id,
      threadId: row.thread_id,
    });
    return 'acknowledge';
  }

  let optionMap: Record<string, string>;
  try {
    optionMap = JSON.parse(row.options_json) as Record<string, string>;
  } catch (err) {
    log.warn('Logical-channel binding click rejected — invalid option map', {
      pendingId: row.id,
      err,
    });
    return 'acknowledge';
  }

  const selectedTarget = optionMap[payload.value];
  if (!selectedTarget) {
    log.warn('Logical-channel binding click rejected — invalid option', {
      pendingId: row.id,
      value: payload.value,
    });
    return 'acknowledge';
  }

  const templateSelection = decodeTemplateSelection(selectedTarget);
  const isUnbind = selectedTarget === LOGICAL_CHANNEL_UNBIND_TARGET;
  const existingBinding = getLogicalChannelBinding(row.channel_type, row.platform_id, row.thread_id);
  let logicalChannelId = selectedTarget;
  let logicalChannel = templateSelection
    ? undefined
    : isUnbind && existingBinding
      ? getLogicalChannel(existingBinding.logical_channel_id)
      : getLogicalChannel(selectedTarget);
  if (!templateSelection && !isUnbind && !logicalChannel) {
    log.warn('Logical-channel binding click rejected — missing logical channel', {
      pendingId: row.id,
      logicalChannelId,
    });
    return 'acknowledge';
  }

  const isAuthorized = isAuthorizedApprover(
    clickerId,
    row.approver_user_id,
    logicalChannel ? logicalChannel.agent_group_id : null,
  );
  if (!isAuthorized) {
    reportUnauthorizedBindingClick(
      row,
      clickerId,
      logicalChannel ? logicalChannel.agent_group_id : null,
      logicalChannel?.id ?? null,
    );
    return 'claimed-without-ack';
  }
  const approverId = clickerId;

  let event: InboundEvent;
  try {
    event = JSON.parse(row.original_message) as InboundEvent;
  } catch (err) {
    log.error('Logical-channel binding: failed to parse stored event', {
      pendingId: row.id,
      err,
    });
    deletePendingLogicalChannelBinding(row.id);
    return 'acknowledge';
  }

  if (isUnbind) {
    const removed = deleteLogicalChannelBindingForEndpoint(row.channel_type, row.platform_id, row.thread_id);
    deletePendingLogicalChannelBinding(row.id);
    log.info('Logical-channel topic unbound', {
      pendingId: row.id,
      previousLogicalChannelId: existingBinding?.logical_channel_id ?? null,
      channelType: row.channel_type,
      platformId: row.platform_id,
      threadId: row.thread_id,
      approverId,
      removed,
    });
    return 'acknowledge';
  }

  let shouldReplay = true;
  const templates = templateSelection ? topicTemplates.get() : null;
  if (templateSelection && !templates) {
    deletePendingLogicalChannelBinding(row.id);
    log.warn('Logical-channel template selected but no extension provides templates', {
      pendingId: row.id,
      templateKind: templateSelection.kind,
    });
    return 'acknowledge';
  }
  if (templateSelection && templates) {
    try {
      const result = templates.create({
        kind: templateSelection.kind,
        thread: row.thread_id ?? '',
        name: getTopicNameFromEvent(event),
        allowRebind: templateSelection.rebind,
      });
      logicalChannelId = result.logicalChannelId;
      logicalChannel = getLogicalChannel(result.logicalChannelId);
      shouldReplay = !templateSelection.rebind;
    } catch (err) {
      deletePendingLogicalChannelBinding(row.id);
      log.warn('Logical-channel template creation failed', {
        pendingId: row.id,
        templateKind: templateSelection.kind,
        rebind: templateSelection.rebind,
        channelType: row.channel_type,
        platformId: row.platform_id,
        threadId: row.thread_id,
        err,
      });
      return 'acknowledge';
    }
  } else if (logicalChannel) {
    if (
      logicalChannelHasDifferentTelegramTopicBinding(
        logicalChannel.id,
        row.channel_type,
        row.platform_id,
        row.thread_id,
      )
    ) {
      deletePendingLogicalChannelBinding(row.id);
      log.warn('Logical-channel binding click rejected — logical channel already bound to another Telegram topic', {
        pendingId: row.id,
        logicalChannelId: logicalChannel.id,
        channelType: row.channel_type,
        platformId: row.platform_id,
        threadId: row.thread_id,
      });
      return 'acknowledge';
    }

    createLogicalChannelBinding({
      id: newId('lcb'),
      logical_channel_id: logicalChannel.id,
      channel_type: row.channel_type,
      platform_id: row.platform_id,
      thread_id: row.thread_id,
      role: 'primary',
      created_at: new Date().toISOString(),
    });
  }

  if (!logicalChannel) {
    log.error('Logical-channel binding click resolved without a logical channel', {
      pendingId: row.id,
      logicalChannelId,
      selectedTarget,
    });
    deletePendingLogicalChannelBinding(row.id);
    return 'acknowledge';
  }

  const senderUserId = extractAndUpsertUser(event);
  if (senderUserId) {
    addMember({
      user_id: senderUserId,
      agent_group_id: logicalChannel.agent_group_id,
      added_by: approverId,
      added_at: new Date().toISOString(),
    });
  }

  deletePendingLogicalChannelBinding(row.id);
  log.info('Logical-channel binding approved — binding created', {
    pendingId: row.id,
    logicalChannelId: logicalChannel.id,
    agentGroupId: logicalChannel.agent_group_id,
    approverId,
    replayOriginalMessage: shouldReplay,
  });

  if (shouldReplay) {
    try {
      await trackInFlight(routeInbound(event));
    } catch (err) {
      log.error('Failed to replay message after logical-channel binding', {
        pendingId: row.id,
        logicalChannelId: logicalChannel.id,
        err,
      });
    }
  }
  return 'acknowledge';
}

function decodeTemplateSelection(target: string): { kind: BindingTemplate; rebind: boolean } | null {
  const decoded = decodeTemplateTarget(target);
  return decoded ? { kind: decoded.template, rebind: decoded.rebind } : null;
}

function getTopicNameFromEvent(event: InboundEvent): string | undefined {
  const parsed = safeJsonParse(event.message.content);
  if (parsed.err) {
    log.warn('getTopicNameFromEvent: content failed JSON.parse', {
      channelType: event.channelType,
      platformId: event.platformId,
      err: parsed.err,
    });
    recordRuntimeEvent({
      severity: 'warn',
      summary: 'topic-name extraction failed (inbound parse)',
      detail: {
        kind: 'observability.snapshot-parse-error',
        source: 'inbound',
        error: parsed.err.message,
      },
    });
  } else if (isJsonObject(parsed.value)) {
    for (const key of ['topicName', 'threadName', 'title']) {
      const value = parsed.value[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return getTopicTitle(event.threadId) ?? undefined;
}

const channelRequestGate: ChannelRequestGateFn = async (mg, event) => {
  await requestChannelApproval({ messagingGroupId: mg.id, event });
};

async function handleChannelApprovalResponse(payload: ResponsePayload): Promise<ResponseDisposition> {
  const row = getPendingChannelApproval(payload.questionId);
  if (!row) return 'unclaimed';

  const clickerId = namespaceClicker(payload.channelType, payload.userId);
  const isAuthorized = isAuthorizedApprover(clickerId, row.approver_user_id, row.agent_group_id);
  if (!isAuthorized) {
    log.warn('Channel registration click rejected — unauthorized clicker', {
      messagingGroupId: row.messaging_group_id,
      clickerId,
      expectedApprover: row.approver_user_id,
    });
    recordRuntimeEvent({
      severity: 'warn',
      summary: 'Unauthorized approval clicker (channel registration)',
      agentGroupId: row.agent_group_id,
      detail: {
        kind: 'security.unauthorized-clicker',
        approvalId: row.messaging_group_id,
        clickerId: clickerId ?? 'unknown',
        expectedApprover: row.approver_user_id,
      },
    });
    return 'claimed-without-ack';
  }
  if (payload.value === 'reject') {
    ignoreChannelRequest(row.messaging_group_id, clickerId ?? row.approver_user_id);
    return 'acknowledge';
  }
  const stored = safeJsonParse(row.original_message);
  const facts = isJsonObject(stored.value)
    ? channelRequestFacts(row.messaging_group_id, stored.value as unknown as InboundEvent)
    : { messagingGroupId: row.messaging_group_id, channelType: payload.channelType, chatKind: 'dm' as const };
  recordChannelRequestEvent('approve-refused', facts, { actor: clickerId ?? undefined });
  log.warn('Channel request click ignored — connecting happens only in the panel', {
    messagingGroupId: row.messaging_group_id,
    value: payload.value,
  });
  return 'claimed-without-ack';
}

export const channelRequestPolicyContribution: RouterPolicyContribution = Object.freeze({
  componentId: 'module:logical-channel-switch',
  policies: Object.freeze({ channelRequestGate, logicalChannelRequestGate }),
});

export const channelApprovalResponseHandlerContribution: ResponseHandlerContribution = Object.freeze({
  componentId: 'module:logical-channel-switch',
  handlers: Object.freeze([
    { name: 'logical-channel-binding', handle: handleLogicalChannelBindingResponse },
    { name: 'channel-approval', handle: handleChannelApprovalResponse },
  ]),
});
