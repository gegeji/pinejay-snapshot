export { requestApproval, requestApprovalWithId, notifyAgent, publishApprovalActions } from './primitive.js';
export type { RequestApprovalOptions } from './primitive.js';
export { handleApprovalsResponse } from './response-handler.js';
export type {
  ApprovalHandler,
  ApprovalHandlerContext,
  ApprovalHandlerResult,
} from '../../shared/contracts/approval-handler.js';
