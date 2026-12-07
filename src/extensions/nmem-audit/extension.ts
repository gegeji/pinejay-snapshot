import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { nmemAuditDeliveryActionContribution } from './delivery-actions.js';

export const nmemAuditHostExtension = defineHostExtension({
  id: 'nmem-audit',
  setup(api) {
    api.addDeliveryActions(nmemAuditDeliveryActionContribution);
  },
});
