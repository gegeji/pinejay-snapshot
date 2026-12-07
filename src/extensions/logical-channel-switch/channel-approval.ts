import { normalizeOptions, type RawOption } from '../../shared/channels/ask-question.js';
import { startOfLocalDay } from '../../shared/contracts/shared/timezone.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getDb } from '../../shared/db/connection.js';
import { getMessagingGroup } from '../../shared/db/messaging-groups.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { getDeliveryAdapter } from '../../core/delivery/delivery-adapter.js';
import { log } from '../../shared/log.js';
import type { InboundEvent } from '../../shared/channels/adapter.js';
import { pickApprovalDelivery, pickApprover } from '../../core/approvals/primitive.js';
import { isJsonObject, safeJsonParse } from '../../shared/util/safe-json.js';
import { GUEST_AGENT_GROUP_ID } from './guest-agent.js';
import { createPendingChannelApproval, hasInFlightChannelApproval } from './pending-channel-approvals.js';

export const DAILY_STRANGER_CARD_LIMIT = 3;
export const CHANNEL_REQUEST_EVENT = 'security.channel-request';
export const ACCESS_REQUESTS_PAGE = '/access-requests';

const APPROVAL_OPTIONS: RawOption[] = [{ label: '忽略', selectedLabel: '已忽略', value: 'reject' }];

export type ChannelRequestOutcome = 'card-sent' | 'card-limit' | 'ignored' | 'connected' | 'approve-refused';

export interface ChannelRequestFacts {
  messagingGroupId: string;
  channelType: string;
  chatKind: 'dm' | 'group';
  senderName?: string;
}

export interface ChannelRequestSettings {
  timezone(): string;
  panelOrigin(): string;
}

let settings: ChannelRequestSettings = { timezone: () => 'UTC', panelOrigin: () => '' };

export function setChannelRequestSettings(next: ChannelRequestSettings): void {
  settings = next;
}

export function recordChannelRequestEvent(
  outcome: ChannelRequestOutcome,
  facts: ChannelRequestFacts,
  extra: { agentGroupId?: string; actor?: string; messagesBefore?: number } = {},
): void {
  const who = facts.senderName ?? facts.channelType;
  recordRuntimeEvent({
    severity: 'info',
    summary: `Channel request ${outcome} (${facts.chatKind}, ${who})`,
    agentGroupId: extra.agentGroupId ?? null,
    detail: { kind: CHANNEL_REQUEST_EVENT, outcome, ...facts, ...extra },
  });
}

export function channelRequestCardsSince(sinceIso: string): number {
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM runtime_events
        WHERE kind = ? AND occurred_at >= ? AND json_extract(detail_json, '$.outcome') = 'card-sent'`,
    )
    .get(CHANNEL_REQUEST_EVENT, sinceIso) as { n: number };
  return row.n;
}

function limitRecordedSince(messagingGroupId: string, sinceIso: string): boolean {
  return (
    getDb()
      .prepare(
        `SELECT 1 FROM runtime_events
          WHERE kind = ? AND occurred_at >= ? AND json_extract(detail_json, '$.outcome') = 'card-limit'
            AND json_extract(detail_json, '$.messagingGroupId') = ?
          LIMIT 1`,
      )
      .get(CHANNEL_REQUEST_EVENT, sinceIso, messagingGroupId) !== undefined
  );
}

export function channelRequestCardsToday(now = new Date()): number {
  return channelRequestCardsSince(startOfLocalDay(now, settings.timezone()));
}

export function channelRequestFacts(messagingGroupId: string, event: InboundEvent): ChannelRequestFacts {
  const mg = getMessagingGroup(messagingGroupId);
  const parsed = safeJsonParse(event.message.content);
  const named = isJsonObject(parsed.value) ? (parsed.value.senderName ?? parsed.value.sender) : undefined;
  return {
    messagingGroupId,
    channelType: mg?.channel_type ?? event.channelType,
    chatKind: mg?.is_group === 1 ? 'group' : 'dm',
    ...(typeof named === 'string' && named ? { senderName: named } : {}),
  };
}

function panelLink(): { label: string; url: string } | undefined {
  const origin = settings.panelOrigin().replace(/\/+$/, '');
  return origin.startsWith('https://') ? { label: '在面板查看', url: `${origin}${ACCESS_REQUESTS_PAGE}` } : undefined;
}

export interface RequestChannelApprovalInput {
  messagingGroupId: string;
  event: InboundEvent;
}

export async function requestChannelApproval(input: RequestChannelApprovalInput): Promise<void> {
  const { messagingGroupId, event } = input;

  if (hasInFlightChannelApproval(messagingGroupId)) return;

  if (!getAgentGroup(GUEST_AGENT_GROUP_ID)) {
    log.warn('Channel request skipped — the guest agent is not set up', { messagingGroupId });
    return;
  }

  const approvers = pickApprover(GUEST_AGENT_GROUP_ID);
  if (approvers.length === 0) {
    log.warn('Channel request skipped — no owner or admin configured', { messagingGroupId });
    return;
  }

  const facts = channelRequestFacts(messagingGroupId, event);
  const delivery = await pickApprovalDelivery(approvers, facts.channelType);
  if (!delivery) {
    log.warn('Channel request skipped — no DM channel for any approver', { messagingGroupId });
    return;
  }

  if (hasInFlightChannelApproval(messagingGroupId)) return;
  const dayStart = startOfLocalDay(new Date(), settings.timezone());
  if (channelRequestCardsSince(dayStart) >= DAILY_STRANGER_CARD_LIMIT) {
    if (!limitRecordedSince(messagingGroupId, dayStart)) recordChannelRequestEvent('card-limit', facts);
    return;
  }

  const who = facts.senderName ?? '有人';
  const title = facts.chatKind === 'group' ? '陌生群里提到了机器人' : '新私信';
  const question =
    facts.chatKind === 'group'
      ? `${who} 在 ${facts.channelType} 的一个群里提到了机器人，接不接入在面板里定。`
      : `${who} 在 ${facts.channelType} 私信了机器人，接不接入在面板里定。`;
  const options = normalizeOptions(APPROVAL_OPTIONS);

  createPendingChannelApproval({
    messaging_group_id: messagingGroupId,
    agent_group_id: GUEST_AGENT_GROUP_ID,
    original_message: JSON.stringify(event),
    approver_user_id: delivery.userId,
    created_at: new Date().toISOString(),
    title,
    question,
    options_json: JSON.stringify(options),
  });

  recordChannelRequestEvent('card-sent', facts);

  const adapter = getDeliveryAdapter();
  if (!adapter) {
    log.error('Channel request row created but no delivery adapter is wired', { messagingGroupId });
    return;
  }

  try {
    await adapter.deliver(
      delivery.messagingGroup.channel_type,
      delivery.messagingGroup.platform_id,
      null,
      'chat-sdk',
      JSON.stringify({
        type: 'ask_question',
        questionId: messagingGroupId,
        title,
        question,
        options,
        ...(panelLink() ? { link: panelLink() } : {}),
      }),
    );
  } catch (err) {
    log.error('Channel request card delivery failed', { messagingGroupId, err });
  }
}
