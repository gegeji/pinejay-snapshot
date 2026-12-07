import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { bootstrapFeed } from './bootstrap.js';
import { getFeedDb, startFeedDb, shutdownFeedDb } from './db.js';
import { createFeedHttpHandler } from './http-server.js';
import { loadFeedFilterConfig } from './filter-config.js';
import { computeFeedFetcherHealth } from './queries.js';
import { feedsHost, installFeedsPeers } from './host-context.js';
import { loadFeedRuntimeEnv } from './runtime-env.js';
import { runFeedFetchMaintenance, runFeedMaintenance } from './sweep-maintenance.js';
import { feedDeliveryActionContribution } from './delivery-bridge.js';
import { feedBriefingContextHook, feedsRouterExtensionContribution } from './router-interceptors.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { isCurrentDeadAlert } from './dead-alert-state.js';
import { createFeedReaderActions } from './reader-actions.js';
import { FEED_AGENT_GROUP_ID } from './caller.js';
import { createFeedRetryCallback } from './telegram-retry-callback.js';
import { recordFeedMessageRefs } from './channel-receipts.js';
import { FEED_EVENT_KINDS } from './event-kinds.js';
import { legacyDigestMarkerSendMethod } from './legacy-digest-marker.js';
import { xBrowserSettings } from '../x-browser/runtime-env.js';
import { entryReadGroupsFrom } from '../../shared/entry-reads.js';
export const feedHostExtension = defineHostExtension({
  id: 'feeds',
  dependsOn: ['x-browser'],
  capabilities: ['agent', 'sessions'],
  setup(api) {
    const entryReadGroups = entryReadGroupsFrom(api.settings);
    api.registerEventKinds(FEED_EVENT_KINDS);
    feedsHost.set({ install: api.install, settings: api.settings });
    installFeedsPeers((id) => api.isExtensionEnabled(id));
    xBrowserSettings.set(api.settings);
    api.addDeliveryActions({
      ...feedDeliveryActionContribution,
      actions: [
        ...feedDeliveryActionContribution.actions,
        ...createFeedReaderActions({
          db: getFeedDb,
          latestSenderUserId: (agentGroupId, sessionId) =>
            api.sessions.query.latestSenderUserId(agentGroupId, sessionId),
        }),
      ],
    });
    api.addRouterExtensions(feedsRouterExtensionContribution);
    api.on('before_wake', feedBriefingContextHook);
    api.registerChannelCallback(createFeedRetryCallback());
    api.registerChannelSendMethod(legacyDigestMarkerSendMethod);
    api.addDeliveryPolicy({
      componentId: 'feeds',
      cancelBeforeAttempt: (messageId) =>
        messageId.startsWith('feed-dead-alert-') && !isCurrentDeadAlert(getFeedDb(), messageId)
          ? 'state-notification-expired'
          : null,
      afterContentParsed: async (input) => ({ decision: 'continue', ...input }),
      afterDestinationAuthorized: async (input) => ({ decision: 'continue', ...input }),
      beforeChannelSend: async (input) => ({ decision: 'continue', ...input }),
      completeAttempt: async (input) => recordFeedMessageRefs(getFeedDb, input),
    });
    api.registerService({
      name: 'store-and-tasks',
      phase: 'prepare',
      failure: 'fail-start',
      start: () => {
        startFeedDb();
        loadFeedRuntimeEnv(api.settings);
        return bootstrapFeed(api);
      },
      stop: () => {
        shutdownFeedDb();
      },
    });
    api.registerContainerService({
      name: 'feed',
      pathPrefix: '/feed',
      urlEnv: 'NANOCLAW_HOST_FEED_URL',
      bearerEnv: 'NANOCLAW_HOST_SERVICE_BEARER',
      agentGroupIds: () => [FEED_AGENT_GROUP_ID, ...entryReadGroups()],
      createHandler: ({ resolveBearerIdentity }) =>
        createFeedHttpHandler(getFeedDb(), {
          resolveBearerIdentity,
          entryReadGroups,
          loadFilterConfig: () => loadFeedFilterConfig('groups/feed_intel/feed-config.yaml'),
          loadFetcherHealth: (date) => computeFeedFetcherHealth(getFeedDb(), date),
        }),
    });
    api.registerSweepJob({
      name: 'fetch',
      failureLabel: 'feed orchestrator tick failed',
      run: ({ rehearsal }) => (rehearsal ? undefined : Promise.resolve().then(() => runFeedFetchMaintenance())),
    });
    api.registerSweepJob({
      name: 'maintenance',
      failureLabel: 'feed maintenance deferred tick failed',
      run: ({ rehearsal }) =>
        rehearsal
          ? undefined
          : Promise.resolve().then(() => {
              runFeedMaintenance({
                reenqueueScore: () => {
                  api.agent.runTask('feed_intel', {
                    session: { kind: 'backend' },
                    id: newId('feed-score-catchup'),
                    prompt:
                      'Run the hourly feed scoring workflow, read_feed_pending(limit=200), apply current preferences, and score every returned item using its actual topic and concrete event identity.',
                    processAfter: new Date().toISOString(),
                    suppressResultText: true,
                    extraContent: { kind: 'hourly_score' },
                    dedupe: 'none',
                  });
                },
              });
            }),
    });
  },
});
