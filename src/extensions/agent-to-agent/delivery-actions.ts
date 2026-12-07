import type { DeliveryActionContribution } from '../../shared/contracts/delivery-action.js';
import { handleCreateAgent } from './create-agent.js';

export const agentToAgentDeliveryActionContribution: DeliveryActionContribution = {
  componentId: 'module:agent-to-agent',
  actions: [{ action: 'create_agent', handler: handleCreateAgent }],
};
