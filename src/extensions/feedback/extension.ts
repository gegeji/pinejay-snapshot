import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { getFeedDb } from '../feeds/db.js';
import { feedbackDeliveryActionContribution } from './delivery-actions.js';
import { feedbackHost } from './host-context.js';
import { createGammaFeedbackCallback } from './telegram-callback.js';

export const feedbackHostExtension = defineHostExtension({
  id: 'feedback',
  dependsOn: ['feeds'],
  setup(api) {
    feedbackHost.set({ install: api.install, settings: api.settings });
    api.addDeliveryActions(feedbackDeliveryActionContribution);
    api.registerChannelCallback(createGammaFeedbackCallback({ feedDb: getFeedDb }));
  },
});
