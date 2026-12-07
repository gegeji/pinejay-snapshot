import { normalizeOptions, type RawOption } from '../../shared/channels/ask-question.js';
import {
  getAllLogicalChannels,
  logicalChannelHasDifferentTelegramTopicBinding,
} from '../../shared/db/logical-channels.js';
import { getMessagingGroup } from '../../shared/db/messaging-groups.js';
import { getDeliveryAdapter } from '../../core/delivery/delivery-adapter.js';
import { log } from '../../shared/log.js';
import type { InboundEvent } from '../../shared/channels/adapter.js';
import type { LogicalChannelRequestGateFn } from '../../shared/contracts/router-policy.js';
import { pickApprovalDelivery, pickApprover } from '../../core/approvals/primitive.js';
import { topicTemplates } from './templates.js';
import {
  cancelOptionCopy,
  channelOptionCopy,
  LOGICAL_CHANNEL_CANCEL_TARGET,
  LOGICAL_CHANNEL_REBIND_BOOK_TARGET,
  LOGICAL_CHANNEL_REBIND_COURSE_TARGET,
  LOGICAL_CHANNEL_REBIND_GENERIC_TARGET,
  LOGICAL_CHANNEL_TEMPLATE_BOOK_TARGET,
  LOGICAL_CHANNEL_TEMPLATE_COURSE_TARGET,
  LOGICAL_CHANNEL_TEMPLATE_GENERIC_TARGET,
  LOGICAL_CHANNEL_UNBIND_TARGET,
  templateOptionCopy,
  UNBIND_OPTION_COPY,
} from '../../shared/contracts/shared/logical-channel-binding-card.js';
import {
  createPendingLogicalChannelBinding,
  deletePendingLogicalChannelBindingsForEndpoint,
  hasInFlightLogicalChannelBinding,
} from './pending-logical-channel-bindings.js';

export const LOGICAL_CHANNEL_REJECT_VALUE = 'x';
export const LOGICAL_CHANNEL_UNBIND_VALUE = 'u';
export const LOGICAL_CHANNEL_TEMPLATE_BOOK_VALUE = 'qb';
export const LOGICAL_CHANNEL_TEMPLATE_GENERIC_VALUE = 'qg';
export const LOGICAL_CHANNEL_TEMPLATE_COURSE_VALUE = 'qc';

export type LogicalChannelBindingRequestMode = 'initial' | 'manage';

export interface RequestLogicalChannelBindingApprovalInput {
  messagingGroupId: string;
  event: InboundEvent;
  mode?: LogicalChannelBindingRequestMode;
}

export async function requestLogicalChannelBindingApproval(
  input: RequestLogicalChannelBindingApprovalInput,
): ReturnType<LogicalChannelRequestGateFn> {
  const { messagingGroupId, event } = input;
  const mode = input.mode ?? 'initial';

  if (hasInFlightLogicalChannelBinding(event.channelType, event.platformId, event.threadId)) {
    if (mode === 'manage') {
      deletePendingLogicalChannelBindingsForEndpoint(event.channelType, event.platformId, event.threadId);
    } else {
      log.debug('Logical-channel binding already in flight — dropping retry', {
        channelType: event.channelType,
        platformId: event.platformId,
        threadId: event.threadId,
      });
      return { status: 'pending' };
    }
  }

  const isTelegramTopic = event.channelType === 'telegram' && /^telegram:-?\d+:\d+$/.test(event.threadId ?? '');
  if (mode === 'manage' && !isTelegramTopic) {
    log.warn('Logical-channel management skipped — /topic is only supported for Telegram forum topics', {
      messagingGroupId,
      channelType: event.channelType,
      platformId: event.platformId,
      threadId: event.threadId,
    });
    return { status: 'not-asked', reason: 'unsupported-thread' };
  }

  const allFrontLogicalChannels = getAllLogicalChannels().filter((channel) => channel.kind === 'front');
  const logicalChannels = isTelegramTopic
    ? []
    : allFrontLogicalChannels.filter(
        (channel) =>
          !logicalChannelHasDifferentTelegramTopicBinding(
            channel.id,
            event.channelType,
            event.platformId,
            event.threadId,
          ),
      );
  if (!isTelegramTopic && allFrontLogicalChannels.length === 0) {
    log.warn('Logical-channel binding skipped — no logical channels configured', {
      messagingGroupId,
      channelType: event.channelType,
      platformId: event.platformId,
      threadId: event.threadId,
    });
    return { status: 'not-asked', reason: 'no-logical-channels' };
  }

  if (mode === 'manage') {
    log.info('Logical-channel management picker requested', {
      messagingGroupId,
      channelType: event.channelType,
      platformId: event.platformId,
      threadId: event.threadId,
    });
  }

  const approvers = pickApprover(null);
  if (approvers.length === 0) {
    log.warn('Logical-channel binding skipped — no owner or global admin configured', {
      messagingGroupId,
    });
    return { status: 'not-asked', reason: 'no-approver' };
  }

  const originMg = getMessagingGroup(messagingGroupId);
  const delivery = await pickApprovalDelivery(approvers, originMg?.channel_type ?? event.channelType);
  if (!delivery) {
    log.warn('Logical-channel binding skipped — no DM channel for any approver', {
      messagingGroupId,
    });
    return { status: 'not-asked', reason: 'no-dm-channel' };
  }

  const pendingId = `b${Math.random().toString(36).slice(2, 9)}`;
  const optionMap: Record<string, string> = Object.fromEntries(
    logicalChannels.map((channel, index) => [index.toString(36), channel.id]),
  );
  const templateOptions: RawOption[] =
    isTelegramTopic && topicTemplates.get()
      ? [
          { ...templateOptionCopy('book', mode === 'manage'), value: LOGICAL_CHANNEL_TEMPLATE_BOOK_VALUE },
          { ...templateOptionCopy('generic', mode === 'manage'), value: LOGICAL_CHANNEL_TEMPLATE_GENERIC_VALUE },
          { ...templateOptionCopy('course', mode === 'manage'), value: LOGICAL_CHANNEL_TEMPLATE_COURSE_VALUE },
        ]
      : [];
  if (templateOptions.length > 0) {
    optionMap[LOGICAL_CHANNEL_TEMPLATE_BOOK_VALUE] =
      mode === 'manage' ? LOGICAL_CHANNEL_REBIND_BOOK_TARGET : LOGICAL_CHANNEL_TEMPLATE_BOOK_TARGET;
    optionMap[LOGICAL_CHANNEL_TEMPLATE_GENERIC_VALUE] =
      mode === 'manage' ? LOGICAL_CHANNEL_REBIND_GENERIC_TARGET : LOGICAL_CHANNEL_TEMPLATE_GENERIC_TARGET;
    optionMap[LOGICAL_CHANNEL_TEMPLATE_COURSE_VALUE] =
      mode === 'manage' ? LOGICAL_CHANNEL_REBIND_COURSE_TARGET : LOGICAL_CHANNEL_TEMPLATE_COURSE_TARGET;
  }
  optionMap[LOGICAL_CHANNEL_REJECT_VALUE] = LOGICAL_CHANNEL_CANCEL_TARGET;

  const managementOptions: RawOption[] =
    mode === 'manage' ? [{ ...UNBIND_OPTION_COPY, value: LOGICAL_CHANNEL_UNBIND_VALUE }] : [];
  if (mode === 'manage') optionMap[LOGICAL_CHANNEL_UNBIND_VALUE] = LOGICAL_CHANNEL_UNBIND_TARGET;
  createPendingLogicalChannelBinding({
    id: pendingId,
    channel_type: event.channelType,
    platform_id: event.platformId,
    thread_id: event.threadId,
    messaging_group_id: messagingGroupId,
    original_message: JSON.stringify(event),
    options_json: JSON.stringify(optionMap),
    approver_user_id: delivery.userId,
    created_at: new Date().toISOString(),
  });

  const options: RawOption[] = [
    ...logicalChannels.map((channel, index) => ({ ...channelOptionCopy(channel.name), value: index.toString(36) })),
    ...templateOptions,
    ...managementOptions,
    { ...cancelOptionCopy(mode === 'manage'), value: LOGICAL_CHANNEL_REJECT_VALUE },
  ];

  const originName = originMg?.name ?? event.platformId;
  const topicName = event.threadId ?? 'default thread';
  const adapter = getDeliveryAdapter();
  if (!adapter) {
    log.error('Logical-channel binding row created but no delivery adapter is wired', {
      pendingId,
      messagingGroupId,
    });
    return { status: 'not-asked', reason: 'no-delivery-adapter' };
  }

  try {
    await adapter.deliver(
      delivery.messagingGroup.channel_type,
      delivery.messagingGroup.platform_id,
      null,
      'chat-sdk',
      JSON.stringify({
        type: 'ask_question',
        questionId: pendingId,
        title:
          mode === 'manage'
            ? 'Manage topic type'
            : isTelegramTopic
              ? 'Choose topic type'
              : 'Logical channel binding needed',
        question:
          mode === 'manage'
            ? `Change or unbind ${originName} / ${topicName}.`
            : isTelegramTopic
              ? `Use ${originName} / ${topicName} for which kind of conversation?`
              : `Bind ${originName} / ${topicName} to which logical channel?`,
        options: normalizeOptions(options),
      }),
    );
    log.info('Logical-channel binding card delivered', {
      pendingId,
      messagingGroupId,
      approver: delivery.userId,
      channelType: event.channelType,
      platformId: event.platformId,
      threadId: event.threadId,
      mode,
    });
    return { status: 'asked' };
  } catch (err) {
    log.error('Logical-channel binding card delivery failed', {
      pendingId,
      messagingGroupId,
      err,
    });
    return { status: 'not-asked', reason: 'delivery-failed' };
  }
}
