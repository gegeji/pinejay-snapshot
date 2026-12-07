import type { DeliveryActionContribution } from '../../shared/contracts/delivery-action.js';
import {
  handleCancelTask,
  handlePauseTask,
  handleResumeTask,
  handleScheduleTask,
  handleUpdateTask,
} from './actions.js';
import {
  handleAcceptSuggestedJobDeliveryAction,
  handleDismissSuggestedJobDeliveryAction,
  handleProposeSuggestedJob,
} from './suggested-jobs-actions.js';

export const schedulingDeliveryActionContribution: DeliveryActionContribution = {
  componentId: 'module:scheduling',
  actions: [
    { action: 'schedule_task', handler: handleScheduleTask },
    { action: 'cancel_task', handler: handleCancelTask },
    { action: 'pause_task', handler: handlePauseTask },
    { action: 'resume_task', handler: handleResumeTask },
    { action: 'update_task', handler: handleUpdateTask },
    { action: 'propose_suggested_job', handler: handleProposeSuggestedJob },
    { action: 'accept_suggested_job', handler: handleAcceptSuggestedJobDeliveryAction },
    { action: 'dismiss_suggested_job', handler: handleDismissSuggestedJobDeliveryAction },
  ],
};
