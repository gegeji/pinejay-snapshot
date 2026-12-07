import type { ApprovalActionContribution } from '../../shared/contracts/approval-handler.js';
import { handleRetiredNmemGovernanceDecision } from './decision.js';
import { NMEM_GOVERNANCE_ACTION, NMEM_GOVERNANCE_REVISION_REASON_ACTION } from './types.js';

export const nmemGovernanceApprovalContribution: ApprovalActionContribution = Object.freeze({
  componentId: 'module:nmem-governance',
  actions: Object.freeze([
    {
      action: NMEM_GOVERNANCE_ACTION,
      handle: handleRetiredNmemGovernanceDecision,
      handledValues: ['approve', 'revise', 'reject'],
    },
    {
      action: NMEM_GOVERNANCE_REVISION_REASON_ACTION,
      handle: handleRetiredNmemGovernanceDecision,
      handledValues: ['evidence', 'conclusion', 'scope', 'sources', 'multiple'],
    },
  ]),
});
