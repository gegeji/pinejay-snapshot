import type { DeliveryActionContribution } from '../../shared/contracts/delivery-action.js';
import { handleRecordAuditEvent } from './record-action.js';

export const auditDeliveryActionContribution: DeliveryActionContribution = {
  componentId: 'module:audit',
  actions: [{ action: 'record_audit_event', handler: handleRecordAuditEvent }],
};
