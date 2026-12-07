import { defineContainerExtension } from '../../shared/container-extensions.js';
import { markCompleted, markProcessing, type MessageInRow } from '../../core/db/messages-in.js';
import { handleRetrospectiveTrigger } from './trigger.js';

export const REVIEW_TRIGGER_KIND = 'review-trigger';
const RETIRED_VERIFICATION_TRIGGER_KIND = 'review-verification-trigger';

export const retrospectiveContainerExtension = defineContainerExtension({
  id: 'retrospective',
  owner: 'retrospective',
  setup(api) {
    api.on('input', {
      name: 'review-trigger',
      async handle(messages: MessageInRow[], { stage }) {
        const retired = messages.filter((m) => m.kind === RETIRED_VERIFICATION_TRIGGER_KIND);
        if (retired.length > 0) {
          markProcessing(retired.map((m) => m.id));
          markCompleted(retired.map((m) => m.id));
          messages = messages.filter((m) => m.kind !== RETIRED_VERIFICATION_TRIGGER_KIND);
        }
        if (stage !== 'turn') return messages;
        const triggers = messages.filter((m) => m.kind === REVIEW_TRIGGER_KIND);
        if (triggers.length === 0) return messages;
        for (const msg of triggers) {
          markProcessing([msg.id]);
          await handleRetrospectiveTrigger(msg, { provider: api.provider(), watchdog: api.watchdog });
          markCompleted([msg.id]);
        }
        return messages.filter((m) => m.kind !== REVIEW_TRIGGER_KIND);
      },
    });
  },
});
