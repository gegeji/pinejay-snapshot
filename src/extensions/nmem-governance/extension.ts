import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { nmemGovernanceDeliveryActionContribution } from './delivery-actions.js';
import { nmemGovernanceApprovalContribution } from './index.js';

export const nmemGovernanceHostExtension = defineHostExtension({
  id: 'nmem-governance',
  setup(api) {
    api.addApprovalActions(nmemGovernanceApprovalContribution);
    api.addDeliveryActions(nmemGovernanceDeliveryActionContribution);
  },
});
