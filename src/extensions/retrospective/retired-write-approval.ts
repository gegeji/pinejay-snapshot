import type { ApprovalActionContribution, ApprovalHandlerContext } from '../../shared/contracts/approval-handler.js';
import type { DeliveryActionContribution } from '../../shared/contracts/delivery-action.js';
import { log } from '../../shared/log.js';

export const RETIRED_WRITE_APPROVAL_ACTION = 'review_write_approval';
export const RETIRED_WRITE_APPROVAL_REPLY = '复盘写入审批已退役，这次决定没有写入任何内容。';

export const retiredWriteApprovalContribution: ApprovalActionContribution = Object.freeze({
  componentId: 'retrospective',
  actions: Object.freeze([
    {
      action: RETIRED_WRITE_APPROVAL_ACTION,
      handledValues: ['approve', 'reject'],
      handle: async (ctx: ApprovalHandlerContext) => {
        ctx.notify(RETIRED_WRITE_APPROVAL_REPLY);
        return { wake: false, auditStatus: 'rejected' as const, auditSummary: 'Review write approval is retired.' };
      },
    },
  ]),
});

export const retiredWriteApprovalDeliveryContribution: DeliveryActionContribution = Object.freeze({
  componentId: 'retrospective',
  actions: Object.freeze([
    {
      action: RETIRED_WRITE_APPROVAL_ACTION,
      handler: async (_content: Record<string, unknown>, session: { id: string; agent_group_id: string }) => {
        log.info('Dropping a retired review write-approval request', {
          sessionId: session.id,
          agentGroupId: session.agent_group_id,
        });
      },
    },
  ]),
});
