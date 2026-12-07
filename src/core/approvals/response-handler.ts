import { wakeContainer } from '../container/container-runner.js';
import { recordAuditEvent } from '../../shared/db/audit-events.js';
import { deletePendingApproval, getPendingApproval, getSession } from '../../shared/db/sessions.js';
import type { ResponseDisposition, ResponsePayload } from '../../shared/contracts/response-handler.js';
import { log } from '../../shared/log.js';
import { writeSystemChat } from '../../shared/host-ops/system-chat.js';
import type { PendingApproval, Session } from '../../shared/types.js';
import { approvalHandlerAccepts, getApprovalHandler, mayResolveApproval } from './primitive.js';

function recordApprovalResponseAudit(input: {
  approval: PendingApproval;
  selectedOption: string;
  userId: string;
  status: 'succeeded' | 'failed' | 'rejected';
  summary: string;
  session?: { id: string; agent_group_id: string; messaging_group_id: string | null } | null;
  metadata?: Record<string, unknown>;
}): void {
  recordAuditEvent({
    actorKind: input.userId ? 'user' : 'system',
    actorId: input.userId || 'unknown-approver',
    action: 'approval_response',
    status: input.status,
    targetKind: 'approval',
    targetId: input.approval.approval_id,
    operationId: input.approval.approval_id,
    causationId: input.approval.approval_id,
    sessionId: input.session?.id ?? input.approval.session_id,
    agentGroupId: input.session?.agent_group_id ?? input.approval.agent_group_id,
    messagingGroupId: input.session?.messaging_group_id ?? null,
    userId: input.userId || null,
    summary: input.summary,
    metadata: {
      action: input.approval.action,
      selectedOption: input.selectedOption,
      ...input.metadata,
    },
  });
}

export async function handleApprovalsResponse(payload: ResponsePayload): Promise<ResponseDisposition> {
  const approval = getPendingApproval(payload.questionId);
  if (!approval) return 'unclaimed';

  if (!isAuthorizedApprovalClick(approval, payload)) {
    log.warn('Ignoring unauthorized approval response', {
      approvalId: approval.approval_id,
      action: approval.action,
      userId: payload.userId,
      channelType: payload.channelType,
    });
    recordApprovalResponseAudit({
      approval,
      selectedOption: payload.value,
      userId: namespacedUserId(payload) ?? '',
      status: 'rejected',
      summary: `Unauthorized approval response ignored — responder lacks admin privilege for ${approval.action}.`,
      metadata: { unauthorized: true, channelType: payload.channelType },
    });
    return 'claimed-without-ack';
  }

  await handleRegisteredApproval(approval, payload.value, namespacedUserId(payload) ?? '');
  return 'acknowledge';
}

function namespacedUserId(payload: ResponsePayload): string | null {
  if (!payload.userId) return null;
  return payload.userId.includes(':') ? payload.userId : `${payload.channelType}:${payload.userId}`;
}

function isAuthorizedApprovalClick(approval: PendingApproval, payload: ResponsePayload): boolean {
  const userId = namespacedUserId(payload);
  if (!userId) return false;

  const agentGroupId =
    approval.agent_group_id ?? (approval.session_id ? (getSession(approval.session_id)?.agent_group_id ?? null) : null);
  return mayResolveApproval(userId, agentGroupId);
}

async function resolvePendingApproval(approval: PendingApproval, session: Session, wake = true): Promise<void> {
  deletePendingApproval(approval.approval_id);
  if (wake) await wakeContainer(session);
}

async function handleRegisteredApproval(
  approval: PendingApproval,
  selectedOption: string,
  userId: string,
): Promise<void> {
  const failWithoutSession = (summary: string): void => {
    recordApprovalResponseAudit({ approval, selectedOption, userId, status: 'failed', summary });
    deletePendingApproval(approval.approval_id);
  };

  if (!approval.session_id) {
    failWithoutSession('Approval response could not be applied because pending row has no session_id.');
    return;
  }
  const session = getSession(approval.session_id);
  if (!session) {
    failWithoutSession('Approval response could not be applied because the session was missing.');
    return;
  }

  const notify = (text: string): void => {
    writeSystemChat(session, text, { idPrefix: 'appr-note', wake: false });
  };

  if (!approvalHandlerAccepts(approval.action, selectedOption)) {
    notify(`Your ${approval.action} request was rejected by admin.`);
    recordApprovalResponseAudit({
      approval,
      selectedOption,
      userId,
      status: 'rejected',
      summary: `Approval rejected for ${approval.action}.`,
      session,
    });
    log.info('Approval rejected', { approvalId: approval.approval_id, action: approval.action, userId });
    await resolvePendingApproval(approval, session);
    return;
  }

  const handler = getApprovalHandler(approval.action);
  if (!handler) {
    log.warn('No approval handler registered — row dropped', {
      approvalId: approval.approval_id,
      action: approval.action,
    });
    notify(`Your ${approval.action} was approved, but no handler is installed to apply it.`);
    recordApprovalResponseAudit({
      approval,
      selectedOption,
      userId,
      status: 'failed',
      summary: 'Approval was approved, but no handler is registered.',
      session,
    });
    await resolvePendingApproval(approval, session);
    return;
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(approval.payload) as Record<string, unknown>;
  } catch (err) {
    recordApprovalResponseAudit({
      approval,
      selectedOption,
      userId,
      status: 'failed',
      summary: `Approval payload could not be parsed: ${err instanceof Error ? err.message : String(err)}`,
      session,
    });
    await resolvePendingApproval(approval, session);
    return;
  }
  payload.approval_id = approval.approval_id;
  try {
    const result = await handler({ session, payload, selectedOption, userId, notify });
    recordApprovalResponseAudit({
      approval,
      selectedOption,
      userId,
      status: result?.auditStatus ?? (selectedOption === 'reject' ? 'rejected' : 'succeeded'),
      summary: result?.auditSummary ?? `Approval decision ${selectedOption} handled for ${approval.action}.`,
      session,
    });
    log.info('Approval handled', {
      approvalId: approval.approval_id,
      action: approval.action,
      selectedOption,
      userId,
    });
    await resolvePendingApproval(approval, session, result?.wake ?? true);
    return;
  } catch (err) {
    log.error('Approval handler threw', { approvalId: approval.approval_id, action: approval.action, err });
    recordApprovalResponseAudit({
      approval,
      selectedOption,
      userId,
      status: 'failed',
      summary: `Approval handler failed: ${err instanceof Error ? err.message : String(err)}`,
      session,
    });
    notify(
      `Your ${approval.action} was approved, but applying it failed: ${err instanceof Error ? err.message : String(err)}.`,
    );
  }

  await resolvePendingApproval(approval, session);
}
