import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getDb } from '../../shared/db/connection.js';
import { idemKey } from '../../shared/db/inbound-journal.js';
import { recordInboundTextCopy } from '../../shared/db/inbound-text-copies.js';
import { createMessagingGroupAgent, setMessagingGroupDeniedAt } from '../../shared/db/messaging-groups.js';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import { routeInbound } from '../../core/router.js';
import { addMember } from '../../core/permissions/db/agent-group-members.js';
import { extractAndUpsertUser } from '../../core/permissions/sender.js';
import { trackInFlight } from '../../shared/inflight-registry.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import type { InboundEvent } from '../../shared/channels/adapter.js';
import type { MessagingGroupAgent } from '../../shared/types.js';
import { log } from '../../shared/log.js';
import { isJsonObject, safeJsonParse } from '../../shared/util/safe-json.js';
import {
  CHANNEL_REQUEST_EVENT,
  channelRequestCardsToday,
  channelRequestFacts,
  DAILY_STRANGER_CARD_LIMIT,
  recordChannelRequestEvent,
} from './channel-approval.js';
import { GUEST_AGENT_GROUP_ID } from './guest-agent.js';
import { deletePendingChannelApproval, getPendingChannelApproval } from './pending-channel-approvals.js';

const RECORD_DAYS = 30;
const PREVIEW_CHARS = 200;

export interface PendingChannelRequest {
  messagingGroupId: string;
  channelType: string;
  chatKind: 'dm' | 'group';
  chatName: string | null;
  senderName: string | null;
  firstMessage: string;
  createdAt: string;
}

export interface ChannelRequestRecord {
  id: string;
  occurredAt: string;
  outcome: string;
  messagingGroupId: string;
  channelType: string;
  chatKind: 'dm' | 'group';
  senderName: string | null;
  agentGroupId: string | null;
  agentName: string | null;
  laterMessages: number | null;
}

export interface ChannelRequestAgent {
  id: string;
  name: string;
  tools: 'none' | 'all' | number;
}

export interface ChannelRequestsView {
  pending: PendingChannelRequest[];
  records: ChannelRequestRecord[];
  agents: ChannelRequestAgent[];
  cardsToday: number;
  cardLimit: number;
}

export type ChannelRequestError = 'not_pending' | 'agent_unavailable' | 'invalid_request' | 'access_denied';

function textOf(event: InboundEvent): { text: string; sender: string | null } {
  const parsed = safeJsonParse(event.message.content);
  if (!isJsonObject(parsed.value)) return { text: '', sender: null };
  const text = typeof parsed.value.text === 'string' ? parsed.value.text : '';
  const named = parsed.value.senderName ?? parsed.value.sender;
  return { text: text.slice(0, PREVIEW_CHARS), sender: typeof named === 'string' && named ? named : null };
}

function agentTools(agentGroupId: string): ChannelRequestAgent['tools'] {
  const config = getGroupConfig(agentGroupId);
  if (config?.toolAccess === 'none') return 'none';
  return config?.mcpTools === undefined ? 'all' : config.mcpTools.length;
}

export function selectableAgents(): ChannelRequestAgent[] {
  const guest = getAgentGroup(GUEST_AGENT_GROUP_ID);
  if (!guest || guest.archived_at) return [];
  return [{ id: guest.id, name: guest.name, tools: agentTools(guest.id) }];
}

function pendingRequests(): PendingChannelRequest[] {
  const rows = getDb()
    .prepare(
      `SELECT p.messaging_group_id, p.original_message, p.created_at, mg.channel_type, mg.is_group, mg.name
         FROM pending_channel_approvals p JOIN messaging_groups mg ON mg.id = p.messaging_group_id
        ORDER BY p.created_at DESC`,
    )
    .all() as Array<{
    messaging_group_id: string;
    original_message: string;
    created_at: string;
    channel_type: string;
    is_group: number;
    name: string | null;
  }>;
  return rows.map((row) => {
    let first = { text: '', sender: null as string | null };
    try {
      first = textOf(JSON.parse(row.original_message) as InboundEvent);
    } catch (err) {
      log.warn('Pending channel request holds an unreadable message', {
        messagingGroupId: row.messaging_group_id,
        err,
      });
    }
    return {
      messagingGroupId: row.messaging_group_id,
      channelType: row.channel_type,
      chatKind: row.is_group === 1 ? 'group' : 'dm',
      chatName: row.name,
      senderName: first.sender,
      firstMessage: first.text,
      createdAt: row.created_at,
    };
  });
}

function recentRecords(now: Date): ChannelRequestRecord[] {
  const since = new Date(now.getTime() - RECORD_DAYS * 86_400_000).toISOString();
  const rows = getDb()
    .prepare(
      `SELECT id, occurred_at, detail_json FROM runtime_events
        WHERE kind = ? AND occurred_at >= ? ORDER BY occurred_at DESC, id DESC LIMIT 500`,
    )
    .all(CHANNEL_REQUEST_EVENT, since) as Array<{ id: string; occurred_at: string; detail_json: string }>;
  const counts = new Map(
    (
      getDb()
        .prepare(
          `SELECT messaging_group_id, message_count FROM unregistered_senders WHERE messaging_group_id IS NOT NULL`,
        )
        .all() as Array<{ messaging_group_id: string; message_count: number }>
    ).map((row) => [row.messaging_group_id, row.message_count]),
  );
  return rows.map((row) => {
    const detail = JSON.parse(row.detail_json) as {
      outcome: string;
      messagingGroupId: string;
      channelType: string;
      chatKind: 'dm' | 'group';
      senderName?: string;
      agentGroupId?: string;
      messagesBefore?: number;
    };
    const total = counts.get(detail.messagingGroupId);
    return {
      id: row.id,
      occurredAt: row.occurred_at,
      outcome: detail.outcome,
      messagingGroupId: detail.messagingGroupId,
      channelType: detail.channelType,
      chatKind: detail.chatKind,
      senderName: detail.senderName ?? null,
      agentGroupId: detail.agentGroupId ?? null,
      agentName: detail.agentGroupId ? (getAgentGroup(detail.agentGroupId)?.name ?? null) : null,
      laterMessages:
        detail.outcome === 'ignored' && detail.messagesBefore !== undefined && total !== undefined
          ? Math.max(0, total - detail.messagesBefore)
          : null,
    };
  });
}

export function channelRequestsView(now = new Date()): ChannelRequestsView {
  return {
    pending: pendingRequests(),
    records: recentRecords(now),
    agents: selectableAgents(),
    cardsToday: channelRequestCardsToday(now),
    cardLimit: DAILY_STRANGER_CARD_LIMIT,
  };
}

function storedEvent(messagingGroupId: string): InboundEvent | null {
  const row = getPendingChannelApproval(messagingGroupId);
  if (!row) return null;
  try {
    return JSON.parse(row.original_message) as InboundEvent;
  } catch (err) {
    log.error('Pending channel request holds an unreadable message', { messagingGroupId, err });
    return null;
  }
}

function messagesSoFar(messagingGroupId: string): number {
  const row = getDb()
    .prepare('SELECT COALESCE(SUM(message_count), 0) AS n FROM unregistered_senders WHERE messaging_group_id = ?')
    .get(messagingGroupId) as { n: number };
  return row.n;
}

export function ignoreChannelRequest(messagingGroupId: string, actor: string): ChannelRequestError | null {
  const row = getPendingChannelApproval(messagingGroupId);
  if (!row) return 'not_pending';
  const event = storedEvent(messagingGroupId);
  setMessagingGroupDeniedAt(messagingGroupId, new Date().toISOString());
  deletePendingChannelApproval(messagingGroupId);
  if (event)
    recordChannelRequestEvent('ignored', channelRequestFacts(messagingGroupId, event), {
      actor,
      messagesBefore: messagesSoFar(messagingGroupId),
    });
  log.info('Channel request ignored', { messagingGroupId, actor });
  return null;
}

export async function connectChannelRequest(
  messagingGroupId: string,
  agentGroupId: string,
  actor: string,
): Promise<ChannelRequestError | null> {
  // TODO: connecting a stranger chat to another agent would need the owner to grant, at connect time,
  // each scope it may use (reply destinations, memory, tools) instead of inheriting that agent's full access.
  if (agentGroupId !== GUEST_AGENT_GROUP_ID) return 'access_denied';
  const agent = getAgentGroup(agentGroupId);
  if (!agent || agent.archived_at) return 'agent_unavailable';
  const pending = getPendingChannelApproval(messagingGroupId);
  if (!pending) return 'not_pending';
  const event = storedEvent(messagingGroupId);
  if (!event) {
    deletePendingChannelApproval(messagingGroupId);
    return 'invalid_request';
  }

  const isGroup = event.threadId !== null;
  const engageMode: MessagingGroupAgent['engage_mode'] = isGroup ? 'mention-sticky' : 'pattern';
  createMessagingGroupAgent({
    id: newId('mga'),
    messaging_group_id: messagingGroupId,
    agent_group_id: agentGroupId,
    engage_mode: engageMode,
    engage_pattern: isGroup ? null : '.',
    sender_scope: 'known',
    ignored_message_policy: 'accumulate',
    session_mode: 'shared',
    priority: 0,
    created_at: new Date().toISOString(),
  });
  const senderUserId = extractAndUpsertUser(event);
  if (senderUserId)
    addMember({
      user_id: senderUserId,
      agent_group_id: agentGroupId,
      added_by: pending.approver_user_id,
      added_at: new Date().toISOString(),
    });
  deletePendingChannelApproval(messagingGroupId);
  recordChannelRequestEvent('connected', channelRequestFacts(messagingGroupId, event), { agentGroupId, actor });
  log.info('Channel request connected', { messagingGroupId, agentGroupId, actor });

  recordInboundTextCopy(idemKey(event), event, event.message.timestamp || new Date().toISOString());
  try {
    await trackInFlight(routeInbound(event));
  } catch (err) {
    log.error('Failed to replay message after connecting a channel request', { messagingGroupId, err });
  }
  return null;
}
