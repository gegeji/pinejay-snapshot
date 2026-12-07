import { randomBytes } from 'node:crypto';

import type { ApprovalHandler } from '../../shared/contracts/approval-handler.js';

import { normalizeOptions, type RawOption } from '../../shared/channels/ask-question.js';
import { recordAuditEvent } from '../../shared/db/audit-events.js';
import { getPrimaryLogicalChannelBinding } from '../../shared/db/logical-channels.js';
import { getMessagingGroup, getMessagingGroupByPlatform } from '../../shared/db/messaging-groups.js';
import { createPendingApproval, deletePendingApproval } from '../../shared/db/sessions.js';
import { enqueueApprovalCardForRetry, getDeliveryAdapter } from '../delivery/delivery.js';
import { PermanentDeliveryError } from '../delivery/delivery-errors.js';
import { log } from '../../shared/log.js';
import { writeSystemChat } from '../../shared/host-ops/system-chat.js';
import type { MessagingGroup, Session } from '../../shared/types.js';
import {
  getAdminsOfAgentGroup,
  getGlobalAdmins,
  getOwners,
  hasAdminPrivilege,
  isGlobalAdmin,
  isOwner,
} from '../permissions/db/user-roles.js';
import { ensureUserDm } from '../permissions/user-dm.js';

const DEFAULT_APPROVE_OPTION = { label: 'Approve', selectedLabel: '✅ Approved', value: 'approve' } as const;
const DEFAULT_REJECT_OPTION = { label: 'Reject', selectedLabel: '❌ Rejected', value: 'reject' } as const;

type ApprovalRequestSession = Pick<Session, 'id' | 'agent_group_id' | 'messaging_group_id' | 'thread_id'>;

/**
 * Telegram wraps button actions as
 * `chat:{"a":"ncq:<questionId>:<value>","v":"<value>"}` and caps that
 * callback at 64 UTF-8 bytes. General host IDs include a timestamp and exceed
 * the cap once wrapped. A 64-bit random suffix is compact enough for the wire
 * contract while remaining collision-resistant for the short-lived pending
 * approval table.
 */
function newApprovalId(): string {
  return `appr-${randomBytes(8).toString('base64url')}`;
}

interface PublishedApprovalActions {
  handlers: ReadonlyMap<string, ApprovalHandler>;
  handledValues: ReadonlyMap<string, ReadonlySet<string>>;
}

let published: PublishedApprovalActions | null = null;

export function publishApprovalActions(table: PublishedApprovalActions): void {
  if (published) throw new Error('Approval action table is already published');
  published = table;
}

export function resetApprovalActionsForTest(): void {
  published = null;
}

export function isApprovalActionTablePublished(): boolean {
  return published !== null;
}

export function getApprovalHandler(action: string): ApprovalHandler | undefined {
  return published?.handlers.get(action);
}

export function approvalHandlerAccepts(action: string, value: string): boolean {
  return published?.handledValues.get(action)?.has(value) ?? value === 'approve';
}

const APPROVAL_DELIVERY_BACKOFF_MS = [250, 1000] as const;

const DETERMINISTIC_DELIVERY_FAILURES: readonly RegExp[] = [/payload too large/i];

function isDeterministicDeliveryFailure(error: unknown): boolean {
  if (error instanceof PermanentDeliveryError) return true;
  const message = error instanceof Error ? error.message : String(error);
  return DETERMINISTIC_DELIVERY_FAILURES.some((pattern) => pattern.test(message));
}

interface ApprovalDeliveryOutcome {
  ok: boolean;
  attempts: number;
  deterministic: boolean;
  error?: unknown;
}

export async function deliverApprovalCardWithRetry(
  send: () => Promise<unknown>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<ApprovalDeliveryOutcome> {
  let attempts = 0;
  let lastError: unknown;

  for (let attempt = 0; attempt <= APPROVAL_DELIVERY_BACKOFF_MS.length; attempt += 1) {
    attempts += 1;
    try {
      await send();
      return { ok: true, attempts, deterministic: false };
    } catch (error) {
      lastError = error;
      if (isDeterministicDeliveryFailure(error)) {
        return { ok: false, attempts, deterministic: true, error };
      }
      const backoff = APPROVAL_DELIVERY_BACKOFF_MS[attempt];
      if (backoff === undefined) break;
      log.warn('Approval card delivery failed; retrying', { attempt: attempts, backoffMs: backoff, err: error });
      await sleep(backoff);
    }
  }

  return { ok: false, attempts, deterministic: false, error: lastError };
}

export function mayResolveApproval(userId: string, agentGroupId: string | null): boolean {
  if (!agentGroupId) {
    return isOwner(userId) || isGlobalAdmin(userId);
  }
  return hasAdminPrivilege(userId, agentGroupId);
}

export function pickApprover(agentGroupId: string | null): string[] {
  const approvers: string[] = [];
  const seen = new Set<string>();
  const add = (id: string): void => {
    if (!seen.has(id)) {
      seen.add(id);
      approvers.push(id);
    }
  };

  if (agentGroupId) {
    for (const r of getAdminsOfAgentGroup(agentGroupId)) add(r.user_id);
  }
  for (const r of getGlobalAdmins()) add(r.user_id);
  for (const r of getOwners()) add(r.user_id);

  return approvers;
}

export async function pickApprovalDelivery(
  approvers: string[],
  originChannelType: string,
): Promise<{ userId: string; messagingGroup: MessagingGroup } | null> {
  if (originChannelType) {
    for (const userId of approvers) {
      if (channelTypeOf(userId) !== originChannelType) continue;
      const mg = await ensureUserDm(userId);
      if (mg) return { userId, messagingGroup: mg };
    }
  }
  for (const userId of approvers) {
    const mg = await ensureUserDm(userId);
    if (mg) return { userId, messagingGroup: mg };
  }
  return null;
}

function channelTypeOf(userId: string): string {
  const idx = userId.indexOf(':');
  return idx < 0 ? '' : userId.slice(0, idx);
}

function resolveLogicalChannelApprovalTarget(
  logicalChannelId: string,
): { userId: string | null; messagingGroup: MessagingGroup; threadId: string | null } | null {
  const binding = getPrimaryLogicalChannelBinding(logicalChannelId);
  if (!binding) return null;
  const messagingGroup = getMessagingGroupByPlatform(binding.channel_type, binding.platform_id);
  if (!messagingGroup) return null;
  return { userId: null, messagingGroup, threadId: binding.thread_id };
}

function recordApprovalRequestAudit(input: {
  session: ApprovalRequestSession;
  approvalId?: string | null;
  action: string;
  status: 'requested' | 'failed' | 'rejected' | 'partial';
  actorKind?: 'agent' | 'system';
  actorId?: string;
  approverId?: string | null;
  approverMessagingGroup?: MessagingGroup | null;
  summary: string;
  metadata?: Record<string, unknown>;
}): void {
  recordAuditEvent({
    actorKind: input.actorKind ?? 'agent',
    actorId: input.actorId ?? input.session.agent_group_id,
    action: 'request_approval',
    status: input.status,
    targetKind: 'approval',
    targetId: input.approvalId ?? null,
    operationId: input.approvalId ?? null,
    causationId: input.approvalId ?? null,
    sessionId: input.session.id,
    agentGroupId: input.session.agent_group_id,
    messagingGroupId: input.session.messaging_group_id,
    userId: input.approverId ?? null,
    summary: input.summary,
    metadata: {
      action: input.action,
      approver: input.approverId ?? null,
      approverMessagingGroupId: input.approverMessagingGroup?.id ?? null,
      approverChannelType: input.approverMessagingGroup?.channel_type ?? null,
      ...input.metadata,
    },
  });
}

export function notifyAgent(session: ApprovalRequestSession, text: string): void {
  writeSystemChat(session, text, { idPrefix: 'sys', wake: session.messaging_group_id !== null });
}

export interface RequestApprovalOptions {
  session: ApprovalRequestSession;
  agentName: string;
  action: string;
  payload: Record<string, unknown>;
  title: string;
  question: string;
  delivery?: 'admin_dm' | 'origin';
  logicalChannelId?: string;
  approveLabel?: string;
  rejectLabel?: string;
  options?: RawOption[];
}

async function requestApprovalInternal(opts: RequestApprovalOptions): Promise<string | null> {
  const { session, action, payload, title, question, agentName } = opts;
  const approvalOptions: RawOption[] = opts.options?.length
    ? opts.options
    : [
        {
          label: opts.approveLabel?.trim() || DEFAULT_APPROVE_OPTION.label,
          selectedLabel: opts.approveLabel?.trim() ? '✅ 已批准' : DEFAULT_APPROVE_OPTION.selectedLabel,
          value: 'approve',
        },
        {
          label: opts.rejectLabel?.trim() || DEFAULT_REJECT_OPTION.label,
          selectedLabel: opts.rejectLabel?.trim() ? '❌ 已拒绝' : DEFAULT_REJECT_OPTION.selectedLabel,
          value: 'reject',
        },
      ];

  const approvers = pickApprover(session.agent_group_id);
  if (approvers.length === 0) {
    recordApprovalRequestAudit({
      session,
      action,
      status: 'failed',
      summary: 'No owner or admin configured to approve.',
      metadata: { agentName },
    });
    notifyAgent(session, `${action} failed: no owner or admin configured to approve.`);
    return null;
  }

  const originChannelType = session.messaging_group_id
    ? (getMessagingGroup(session.messaging_group_id)?.channel_type ?? '')
    : '';

  const originMessagingGroup = session.messaging_group_id ? getMessagingGroup(session.messaging_group_id) : undefined;
  const target = opts.logicalChannelId
    ? resolveLogicalChannelApprovalTarget(opts.logicalChannelId)
    : opts.delivery === 'origin' && originMessagingGroup
      ? { userId: null, messagingGroup: originMessagingGroup, threadId: session.thread_id }
      : await pickApprovalDelivery(approvers, originChannelType).then((picked) =>
          picked ? { ...picked, threadId: null } : null,
        );
  if (!target) {
    recordApprovalRequestAudit({
      session,
      action,
      status: 'failed',
      summary: 'No reachable DM channel found for any eligible approver.',
      metadata: { agentName, approvers },
    });
    notifyAgent(session, `${action} failed: no DM channel found for any eligible approver.`);
    return null;
  }

  const approvalId = newApprovalId();
  const normalizedOptions = normalizeOptions(approvalOptions);
  try {
    createPendingApproval({
      approval_id: approvalId,
      session_id: session.id,
      request_id: approvalId,
      action,
      payload: JSON.stringify(payload),
      created_at: new Date().toISOString(),
      agent_group_id: session.agent_group_id,
      channel_type: target.messagingGroup.channel_type,
      platform_id: target.messagingGroup.platform_id,
      title,
      question,
      options_json: JSON.stringify(normalizedOptions),
    });
  } catch (err) {
    recordApprovalRequestAudit({
      session,
      approvalId,
      action,
      status: 'failed',
      approverId: target.userId,
      approverMessagingGroup: target.messagingGroup,
      summary: `Approval request could not be persisted: ${err instanceof Error ? err.message : String(err)}`,
      metadata: { agentName, title },
    });
    throw err;
  }

  const adapter = getDeliveryAdapter();
  if (!adapter) {
    recordApprovalRequestAudit({
      session,
      approvalId,
      action,
      status: 'failed',
      actorKind: 'system',
      actorId: 'approvals',
      approverId: target.userId,
      approverMessagingGroup: target.messagingGroup,
      summary: 'Approval request could not be delivered because no delivery adapter is registered.',
      metadata: { agentName },
    });
    deletePendingApproval(approvalId);
    notifyAgent(session, `${action} failed: no delivery adapter is available for approval request.`);
    return null;
  }

  const cardPayload = JSON.stringify({
    type: 'ask_question',
    questionId: approvalId,
    title,
    question,
    options: approvalOptions,
  });

  const delivery = await deliverApprovalCardWithRetry(() =>
    adapter.deliver(
      target.messagingGroup.channel_type,
      target.messagingGroup.platform_id,
      target.threadId,
      'chat-sdk',
      cardPayload,
    ),
  );

  if (!delivery.ok && !delivery.deterministic) {
    enqueueApprovalCardForRetry({
      session,
      messagingGroup: target.messagingGroup,
      threadId: target.threadId,
      approvalId,
      cardPayload,
    });
    log.warn('Approval card inline delivery failed; queued for durable retry', {
      action,
      approvalId,
      attempts: delivery.attempts,
      err: delivery.error,
    });
    recordApprovalRequestAudit({
      session,
      approvalId,
      action,
      status: 'partial',
      actorKind: 'system',
      actorId: 'approvals',
      approverId: target.userId,
      approverMessagingGroup: target.messagingGroup,
      summary:
        `Approval card inline delivery failed after ${delivery.attempts} attempt(s); queued for durable retry: ` +
        `${delivery.error instanceof Error ? delivery.error.message : String(delivery.error)}`,
      metadata: { agentName, attempts: delivery.attempts, queued: true },
    });
    return approvalId;
  }

  if (!delivery.ok) {
    const err = delivery.error;
    const cause = err instanceof Error ? err.message : String(err);
    log.error('Failed to deliver approval card', {
      action,
      approvalId,
      attempts: delivery.attempts,
      deterministic: delivery.deterministic,
      err,
    });
    recordApprovalRequestAudit({
      session,
      approvalId,
      action,
      status: 'failed',
      actorKind: 'system',
      actorId: 'approvals',
      approverId: target.userId,
      approverMessagingGroup: target.messagingGroup,
      summary: `Approval request delivery failed after ${delivery.attempts} attempt(s): ${cause}`,
      metadata: { agentName, attempts: delivery.attempts, deterministic: delivery.deterministic },
    });
    deletePendingApproval(approvalId);
    const destination = target.userId ? `approver ${target.userId}` : 'the admin channel';
    notifyAgent(
      session,
      `${action} failed: could not deliver the approval request to ${destination} after ` +
        `${delivery.attempts} attempt(s) — ${cause}.`,
    );
    return null;
  }

  recordApprovalRequestAudit({
    session,
    approvalId,
    action,
    status: 'requested',
    approverId: target.userId,
    approverMessagingGroup: target.messagingGroup,
    summary: `Approval requested for ${action}.`,
    metadata: { agentName, title },
  });
  log.info('Approval requested', {
    action,
    approvalId,
    agentName,
    approver: target.userId,
    delivery: opts.delivery ?? 'admin_dm',
  });
  return approvalId;
}

export async function requestApproval(opts: RequestApprovalOptions): Promise<void> {
  await requestApprovalInternal(opts);
}

export async function requestApprovalWithId(opts: RequestApprovalOptions): Promise<string | null> {
  return requestApprovalInternal(opts);
}
