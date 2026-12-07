import type { DeliveryActionContribution, DeliveryActionHandler } from '../../shared/contracts/delivery-action.js';
import { handlePromoteDeliveryAction } from './curation-actions.js';
import { handleHermesFeedbackDeliveryAction } from './feedback-action.js';
import { HERMES_REVIEW_PUBLISH_ACTION } from './review-publish.js';

export function createHermesDeliveryActionContribution(
  publishReview: DeliveryActionHandler,
): DeliveryActionContribution {
  return {
    componentId: 'module:hermes',
    actions: [
      { action: 'record_hermes_feedback', handler: handleHermesFeedbackDeliveryAction },
      { action: 'promote_auto_rule_to_manual', handler: handlePromoteDeliveryAction },
      { action: HERMES_REVIEW_PUBLISH_ACTION, handler: publishReview },
    ],
  };
}
