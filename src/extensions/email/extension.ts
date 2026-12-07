import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { getFeedDb } from '../feeds/db.js';
import {
  createEmitEmailDigestAction,
  EMAIL_DIGEST_AGENT_GROUP_ID,
  finalizeDueEmailDigestWindows,
  type EmitEmailDigestDeps,
} from './delivery-handler.js';
import { loadEmailConfig } from './config.js';
import { deliverEmailDigest, getPrimaryBinding } from './delivery.js';
import { bindEmailHostAPI } from './digest.js';
import { runEmailMaintenance, takePendingEmailWork, EMAIL_TASK_WATCHDOG_MS } from './sweep-maintenance.js';
import { runEmailFetchFreshnessJob } from './fetch-freshness.js';
import { emailHost } from './host-context.js';
import { createEmailHttpHandler } from './http-service.js';
import { readingCallback } from './reading-callback.js';
import { emailReaderCallback } from './telegram-reader-callback.js';
import { EMAIL_EVENT_KINDS } from './event-kinds.js';
import { entryReadGroupsFrom } from '../../shared/entry-reads.js';
import { onEmailFetchCompleted } from './fetch-listeners.js';
import { createEmailGate, emailGateSettingsFrom } from './gate-runner.js';
import { digestChatContextHook } from './digest-chat-context.js';
function digestDeliveryDeps(): EmitEmailDigestDeps {
  const db = getFeedDb();
  return {
    sendMessage: async (logicalChannelId, text, document, notificationSourceIds) => {
      await deliverEmailDigest(logicalChannelId, text, { readerDb: db, document, notificationSourceIds });
    },
    updateMessage: async (logicalChannelId, messageId, text, document) => {
      await deliverEmailDigest(logicalChannelId, text, {
        readerDb: db,
        document,
        updatePlatformMessageId: messageId,
      });
    },
  };
}
export const emailHostExtension = defineHostExtension({
  id: 'email',
  dependsOn: ['feeds'],
  capabilities: ['agent', 'models'],
  setup(api) {
    const entryReadGroups = entryReadGroupsFrom(api.settings);
    const gate = createEmailGate({
      db: getFeedDb,
      models: api.models,
      settings: emailGateSettingsFrom(api.settings),
    });
    onEmailFetchCompleted('mail-gate', (event) => gate.onFetchCompleted(event));
    api.registerEventKinds(EMAIL_EVENT_KINDS);
    emailHost.set(api.install);
    bindEmailHostAPI(api);
    api.registerChannelCallback(emailReaderCallback);
    api.registerChannelCallback(readingCallback);
    api.on('before_wake', digestChatContextHook);
    api.registerContainerService({
      name: 'email',
      pathPrefix: '/email',
      urlEnv: 'NANOCLAW_HOST_EMAIL_URL',
      bearerEnv: 'NANOCLAW_HOST_SERVICE_BEARER',
      agentGroupIds: () => [EMAIL_DIGEST_AGENT_GROUP_ID, ...entryReadGroups()],
      createHandler: ({ resolveBearerIdentity }) =>
        createEmailHttpHandler(getFeedDb(), resolveBearerIdentity, {
          entryReadGroups,
          timezone: () => api.install.timezone,
          gate,
        }),
    });
    api.registerSweepJob({
      name: 'email-lane',
      failureLabel: 'email task tick failed',
      watchdogMs: EMAIL_TASK_WATCHDOG_MS,
      run: ({ now, rehearsal }) => {
        if (rehearsal || !runEmailMaintenance({ now, isDeliveryBound: (id) => !!getPrimaryBinding(id) })) return;
        const work = takePendingEmailWork();
        return work ? Promise.resolve().then(work) : undefined;
      },
    });
    api.registerSweepJob({
      name: 'email-gate-backfill',
      failureLabel: 'mail gate backfill failed',
      run: ({ rehearsal }) => {
        if (!rehearsal) gate.backfill();
      },
    });
    api.registerSweepJob({
      name: 'email-fetch-freshness',
      failureLabel: 'email fetch freshness check failed',
      run: runEmailFetchFreshnessJob,
    });
    api.registerSweepJob({
      name: 'email-digest-windows',
      failureLabel: 'email digest window send failed',
      watchdogMs: EMAIL_TASK_WATCHDOG_MS,
      run: ({ now, rehearsal }) =>
        rehearsal ? undefined : finalizeDueEmailDigestWindows(getFeedDb(), digestDeliveryDeps(), now),
    });
    api.addDeliveryActions({
      componentId: 'email',
      actions: [
        {
          action: 'emit_email_digest',
          handler: createEmitEmailDigestAction({
            db: getFeedDb,
            delivery: digestDeliveryDeps,
            digestLogicalChannelId: () => loadEmailConfig().delivery?.logical_channel ?? null,
          }),
        },
      ],
    });
  },
});
