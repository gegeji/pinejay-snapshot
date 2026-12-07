import type { InboundEvent } from '../../shared/channels/adapter.js';
import type { ResponseDisposition, ResponsePayload } from '../../shared/contracts/response-handler.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { trackInFlight } from '../../shared/inflight-registry.js';
import { log } from '../../shared/log.js';
import { routeInbound } from '../router.js';
import { isAuthorizedApprover, namespaceClicker } from './approver-auth.js';
import { addMember } from './db/agent-group-members.js';
import { deletePendingSenderApproval, getPendingSenderApproval } from './db/pending-sender-approvals.js';

export async function handleSenderApprovalResponse(payload: ResponsePayload): Promise<ResponseDisposition> {
  const row = getPendingSenderApproval(payload.questionId);
  if (!row) return 'unclaimed';

  const clickerId = namespaceClicker(payload.channelType, payload.userId);
  const isAuthorized = isAuthorizedApprover(clickerId, row.approver_user_id, row.agent_group_id);
  if (!isAuthorized) {
    log.warn('Unknown-sender approval click rejected — unauthorized clicker', {
      approvalId: row.id,
      clickerId,
      expectedApprover: row.approver_user_id,
    });
    recordRuntimeEvent({
      severity: 'warn',
      summary: 'Unauthorized approval clicker (sender approval)',
      agentGroupId: row.agent_group_id,
      detail: {
        kind: 'security.unauthorized-clicker',
        approvalId: row.id,
        clickerId: clickerId ?? 'unknown',
        expectedApprover: row.approver_user_id,
      },
    });
    return 'claimed-without-ack';
  }
  const approverId = clickerId;
  const approved = payload.value === 'approve';

  if (approved) {
    addMember({
      user_id: row.sender_identity,
      agent_group_id: row.agent_group_id,
      added_by: approverId,
      added_at: new Date().toISOString(),
    });
    log.info('Unknown sender approved — member added', {
      approvalId: row.id,
      senderIdentity: row.sender_identity,
      agentGroupId: row.agent_group_id,
      approverId,
    });

    deletePendingSenderApproval(row.id);

    try {
      const event = JSON.parse(row.original_message) as InboundEvent;
      await trackInFlight(routeInbound(event));
    } catch (err) {
      log.error('Failed to replay message after sender approval', { approvalId: row.id, err });
    }
    return 'acknowledge';
  }

  log.info('Unknown sender denied', {
    approvalId: row.id,
    senderIdentity: row.sender_identity,
    agentGroupId: row.agent_group_id,
    approverId,
  });
  deletePendingSenderApproval(row.id);
  return 'acknowledge';
}
