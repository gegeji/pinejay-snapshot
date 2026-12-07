import type { DeliveryActionContribution } from '../../shared/contracts/delivery-action.js';
import { log } from '../../shared/log.js';

export const NMEM_AUDIT_REPORT_ACTION = 'nmem_audit_report';

export const nmemAuditDeliveryActionContribution: DeliveryActionContribution = {
  componentId: 'module:nmem-audit',
  actions: [
    {
      action: NMEM_AUDIT_REPORT_ACTION,
      handler: async (_content, session) => {
        log.warn('Dropped a retired nMem audit report', { sessionId: session.id });
      },
    },
  ],
};
