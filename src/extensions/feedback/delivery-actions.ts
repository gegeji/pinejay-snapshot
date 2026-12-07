import type { DeliveryActionContribution } from '../../shared/contracts/delivery-action.js';
import { handleRecordFeedbackDeliveryAction } from './feedback-action.js';

export const feedbackDeliveryActionContribution: DeliveryActionContribution = {
  componentId: 'module:feedback',
  actions: [{ action: 'record_feedback', handler: handleRecordFeedbackDeliveryAction }],
};
