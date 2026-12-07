import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { schedulingDeliveryActionContribution } from './delivery-actions.js';
import { schedulingHost } from './host-context.js';
import { handleAcceptSuggestedJob, handleDismissSuggestedJob } from './suggested-jobs-actions.js';
import { suggestedJobStore } from './suggested-jobs-db.js';

export const schedulingHostExtension = defineHostExtension({
  id: 'scheduling',
  capabilities: ['agent', 'sessions'],
  setup(api) {
    schedulingHost.set({ agent: api.agent, sessions: api.sessions, timezone: api.install.timezone });
    api.addDeliveryActions(schedulingDeliveryActionContribution);
    api.provideSuggestedJobs(suggestedJobStore);
    api.registerBoardWriteBackends({
      acceptSuggestedJob: (session, suggestionId) => handleAcceptSuggestedJob({ suggestionId }, session),
      dismissSuggestedJob: (session, suggestionId) => handleDismissSuggestedJob({ suggestionId }, session),
    });
  },
});
