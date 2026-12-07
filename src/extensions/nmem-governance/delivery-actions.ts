import type { DeliveryActionContribution, DeliveryActionHandler } from '../../shared/contracts/delivery-action.js';
import { log } from '../../shared/log.js';
import { NMEM_GOVERNANCE_ACTION, NMEM_GOVERNANCE_PUBLISH_ACTION } from './types.js';

export const dropRetiredNmemGovernanceAction: DeliveryActionHandler = async (content, session) => {
  log.warn('Dropped a retired nMem governance action', { action: content.action, sessionId: session.id });
};

export const nmemGovernanceDeliveryActionContribution: DeliveryActionContribution = {
  componentId: 'module:nmem-governance',
  actions: [
    { action: NMEM_GOVERNANCE_ACTION, handler: dropRetiredNmemGovernanceAction },
    { action: NMEM_GOVERNANCE_PUBLISH_ACTION, handler: dropRetiredNmemGovernanceAction },
  ],
};
