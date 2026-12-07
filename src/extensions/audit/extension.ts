import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { auditDeliveryActionContribution } from './delivery-actions.js';

export const auditHostExtension = defineHostExtension({
  id: 'audit',
  setup(api) {
    api.addDeliveryActions(auditDeliveryActionContribution);
  },
});
