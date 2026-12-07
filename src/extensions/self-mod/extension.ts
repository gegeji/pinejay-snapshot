import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { selfModDeliveryActionContribution } from './delivery-actions.js';
import { SELF_MOD_EVENT_KINDS } from './event-kinds.js';
import { selfModApprovalContribution } from './index.js';

export const selfModHostExtension = defineHostExtension({
  id: 'self-mod',
  setup(api) {
    api.registerEventKinds(SELF_MOD_EVENT_KINDS);
    api.addApprovalActions(selfModApprovalContribution);
    api.addDeliveryActions(selfModDeliveryActionContribution);
  },
});
