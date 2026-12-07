import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import path from 'node:path';

import { chronicleFactWritesFragment } from './agent-instruction-fragment.js';
import { apply as chronicleApply } from './chronicle-writer.js';
import { chronicleServiceGroupIds, setChronicleEntryReadGroups } from './db/access-policy.js';
import { entryReadGroupsFrom } from '../../shared/entry-reads.js';
import { useChronicleDbAt } from './db/connection.js';
import { recordPromptSync, setPromptGroupsDir } from './db/prompt-version.js';
import { CHRONICLE_SYNCED_FILES, errorKind, syncChroniclePrompts } from './prompt-sync.js';
import { setTraceTimeoutSetting } from './db/traces.js';
import { CHECK_ASSISTANT_PLATFORM_ID, createWebAdapter, submitWebMessage, WEB_CHANNEL_TYPE } from './web-channel.js';
import { bootstrapCheckAssistant, createCheckAssistant, readCheckAssistantRules } from './check-assistant.js';
import { chronicleCheckAssistantRoute } from './panel/check-assistant-route.js';
import { getReadonlyDb } from './db/connection.js';
import { checkAssistantSaid } from './db/check-views.js';
import { CHRONICLE_CHECK_ASSISTANT_GROUP_ID } from './db/access-policy.js';
import { getMessagingGroupByPlatform } from '../../shared/db/messaging-groups.js';
import { findSessionForAgent, updateSession } from '../../shared/db/sessions.js';
import { CHRONICLE_COMMAND_KIND, dispatchChronicleCommandScoped } from './host/chronicle-dispatcher.js';
import { startChronicleHostEndpoint } from './host/chronicle-host-endpoint.js';
import { chronicleGroundingHook, chronicleTraceObserver } from './host/chronicle-trace-emit.js';
import { sweepChronicleTraces } from './host/trace-sweep.js';
import { createChronicleAgentQueryHandler } from './panel/agent-query-route.js';
import { CHRONICLE_WRITE_PATH, createChronicleAgentWriteHandler } from './panel/agent-write-route.js';
import { chronicleConversationBoardRoute } from './panel/conversation-routes.js';
import { chronicleCheckWriteRoute } from './panel/check-write-routes.js';
import { requestMemberReview } from './member-review-task.js';
import { chronicleMemberWriteRoute } from './panel/member-write-route.js';
import { chronicleSummaryWriteRoute } from './panel/summary-write-route.js';
import { chronicleDraftRoute } from './drafts/routes.js';
import { createVoiceDraftGenerator } from './voice/draft-generator.js';
import { readVoiceRuntimeConfig } from './voice/realtime-session.js';
import { chronicleVoiceBoardRoute, defaultVoiceRouteDeps } from './voice/routes.js';
import {
  draftBookName,
  draftsCommand,
  draftSourceConfigured,
  draftWatcherTick,
  readDraftLibrary,
  startDraftWatcher,
  stopDraftWatcher,
} from './drafts/watcher.js';
import { requestPanelSummary, resolveWriterModel } from './entity-summary-task.js';
import { chronicleReadBoardRoute } from './panel/read-routes.js';
import { reconstructConversation } from './panel/history.js';
import { chronicleSseHub } from './panel/sse-hub.js';
import { chronicleSessionEvidenceReader } from './panel/session-evidence.js';
import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import {
  createConversation,
  listConversations,
  touchConversation,
} from '../../shared/db/chronicle-web-conversations.js';
import { closeHttpServer } from '../../shared/host-runtime/http-server.js';
import { log } from '../../shared/log.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { bootstrapChronicleWeb, markChronicleWebDisabled } from './web/bootstrap.js';
import { bootstrapChronicle } from './bootstrap.js';
import { checkCliCommand } from './check-cli.js';
import {
  checkSettings,
  currentAutofixState,
  kickCheckFunnel,
  runCheckTickOnce,
  setCheckSettingReader,
  startCheckFunnel,
  stopCheckFunnel,
} from './check-funnel.js';
import { setCheckHomeSettings } from './db/check-board.js';
import { requestRecheck } from './db/check-suspects.js';
import { getWritableDb } from './db/connection.js';
import { startClarificationSurfacer, stopClarificationSurfacer } from './clarification-surfacer.js';
import { bootstrapChronicleCompilerTasks, CHRONICLE_COMPILER_GROUP_ID } from './compiler.js';
import { bindChronicleHost, chronicleConfig, chronicleHost } from './host.js';
import { notifyChronicleIngestFailed } from './ingest-failure-notice.js';
import { requestDraftReply } from './drafts/reply.js';
import { CHRONICLE_EVENT_KINDS } from './event-kinds.js';
import { wikiHandoffSweep } from './wiki-handoff.js';
import { wikiHandoffsForChronicle } from '../wiki/chronicle-handoffs.js';
import { wikiTopicsForEntities } from '../wiki/page-entities.js';
import { chronicleWikiTopicsRoute } from './wiki-topics-route.js';

export const chronicleHostExtension = defineHostExtension({
  id: 'chronicle',
  capabilities: ['agent', 'board', 'containers', 'messages', 'models', 'sessions', 'state'],
  whenDisabled: markChronicleWebDisabled,
  setup(api) {
    setChronicleEntryReadGroups(entryReadGroupsFrom(api.settings));
    api.registerEventKinds(CHRONICLE_EVENT_KINDS);
    api.contributeInstructionFragment(chronicleFactWritesFragment);
    chronicleConfig.set({ install: api.install, settings: api.settings });
    useChronicleDbAt(path.resolve(api.install.dataDir, 'chronicle', 'chronicle.db'));
    setPromptGroupsDir(api.install.groupsDir);
    setTraceTimeoutSetting(() => api.settings.get('CHRONICLE_TRACE_TIMEOUT_MINUTES', { source: 'process' }));
    setCheckSettingReader((key) => api.settings.get(key, { source: 'process' }));
    setCheckHomeSettings(() => {
      const s = checkSettings();
      return {
        dailyCalls: s.dailyCalls,
        autofixDaily: s.autofixDaily,
        autofixOpen: currentAutofixState(getReadonlyDb()).open,
      };
    });
    api.registerCliCommand(checkCliCommand());
    api.registerSessionEvidenceReader(chronicleSessionEvidenceReader);
    api.registerChannelAdapter(WEB_CHANNEL_TYPE, { factory: createWebAdapter });
    api.contributeContainerConfig({
      name: 'check assistant isolation',
      allowSharedData: (agentGroupId) => agentGroupId !== CHRONICLE_CHECK_ASSISTANT_GROUP_ID,
    });
    const checkAssistant = createCheckAssistant({
      readDb: () => getReadonlyDb(),
      apply: chronicleApply,
      session: (threadId) => {
        const mg = getMessagingGroupByPlatform('web', CHECK_ASSISTANT_PLATFORM_ID);
        const session = mg ? findSessionForAgent(CHRONICLE_CHECK_ASSISTANT_GROUP_ID, mg.id, threadId) : undefined;
        return session
          ? { id: session.id, containerRunning: ['running', 'idle'].includes(session.container_status) }
          : null;
      },
      submit: (threadId, text) => submitWebMessage(threadId, text, CHECK_ASSISTANT_PLATFORM_ID),
      turns: (sessionId) => api.sessions.query.chatTurns(CHRONICLE_CHECK_ASSISTANT_GROUP_ID, sessionId),
      inboundStatus: (sessionId, messageId) =>
        api.sessions.query.inboundStatus(CHRONICLE_CHECK_ASSISTANT_GROUP_ID, sessionId, [messageId])[0]?.status ??
        'missing',
      wake: (sessionId) => api.agent.wake(CHRONICLE_CHECK_ASSISTANT_GROUP_ID, sessionId),
      close: (sessionId, reason) => {
        updateSession(sessionId, { status: 'closed' });
        api.containers.restartSession(CHRONICLE_CHECK_ASSISTANT_GROUP_ID, sessionId, reason);
      },
      broadcast: (threadId, message) => chronicleSseHub.broadcast(threadId, message),
      rules: () => readCheckAssistantRules(api.install.storageRoots().codeRoot),
    });
    let workersEnabled = false;
    const workersRun = (context: { rehearsal: boolean }) => workersEnabled && !context.rehearsal;

    api.registerService({
      name: 'Chronicle bootstrap',
      phase: 'prepare',
      failure: 'fail-start',
      async start() {
        bindChronicleHost(api);
        try {
          const { codeRoot, workspaceRoot } = api.install.storageRoots();
          syncChroniclePrompts({ codeRoot, workspaceRoot });
        } catch (err) {
          log.error('chronicle prompt files could not be synced', { errorType: errorKind(err) });
          recordPromptSync(
            CHRONICLE_SYNCED_FILES.map(({ folder, file }) => ({
              file: `${folder}/${file}`,
              codeHash: null,
              workspaceHash: null,
              action: 'error' as const,
              backup: null,
              errorType: errorKind(err),
            })),
          );
        }
        const bootstrap = bootstrapChronicle();
        if (bootstrap.skipped) {
          log.warn('chronicle bootstrap skipped — chronicle not wired', { reason: bootstrap.skipped });
          return;
        }
        log.info('chronicle bootstrap', {
          sessionId: bootstrap.sessionId,
          retiredSeries: bootstrap.retiredSeries,
        });
        const bootMigrate = await chronicleApply({ op: 'migrate', actor: 'host-boot', argv: [] });
        if (!bootMigrate.ok) log.warn('chronicle migrate at boot failed', { error: bootMigrate.error });
        else if (bootMigrate.stdout && !bootMigrate.stdout.endsWith(': none'))
          log.info('chronicle migrate at boot', { applied: bootMigrate.stdout });
        bootstrapChronicleCompilerTasks();
        workersEnabled = true;
      },
    });

    api.registerService({
      name: 'Chronicle web bootstrap',
      phase: 'prepare',
      failure: 'fail-start',
      start() {
        bootstrapChronicleWeb(api.agent);
        bootstrapCheckAssistant(api.agent);
        log.info('chronicle-web bootstrap done');
      },
    });

    api.registerService<Server>({
      name: 'Chronicle host endpoint',
      phase: 'listen',
      failure: 'fail-start',
      start: () =>
        startChronicleHostEndpoint({
          portSetting: api.settings.get('NANOCLAW_HOST_CHRONICLE_PORT', { source: 'process' }),
          trigger: { rehearsal: () => api.install.rehearsal(), checkTick: runCheckTickOnce },
        }),
      stop: (server) => closeHttpServer(server),
      probe: (server) => ({
        name: 'chronicle-host-endpoint',
        host: '127.0.0.1',
        port: (server.address() as AddressInfo).port,
      }),
    });

    api.registerService({
      name: 'Chronicle clarification surfacer',
      phase: 'background',
      failure: 'fail-start',
      enabled: workersRun,
      start: () => startClarificationSurfacer(),
      stop: () => stopClarificationSurfacer(),
    });
    api.registerService({
      name: 'Chronicle draft watcher',
      phase: 'background',
      failure: 'degrade',
      enabled: workersRun,
      start: () => startDraftWatcher(),
      stop: () => stopDraftWatcher(),
    });
    api.registerService({
      name: 'Chronicle system check',
      phase: 'background',
      failure: 'degrade',
      enabled: workersRun,
      start: () => startCheckFunnel(chronicleHost().models),
      stop: () => stopCheckFunnel(),
    });

    api.registerContainerService({
      name: 'chronicle',
      pathPrefix: '/chronicle',
      agentGroupIds: chronicleServiceGroupIds,
      urlEnv: 'NANOCLAW_HOST_CHRONICLE_URL',
      bearerEnv: 'NANOCLAW_CHRONICLE_BEARER',
      agentGroupIdEnv: 'CHRONICLE_ACTOR',
      createHandler({ resolveBearerIdentity }) {
        const queryHandler = createChronicleAgentQueryHandler({ resolveBearerIdentity });
        const writeHandler = createChronicleAgentWriteHandler({
          resolveBearerIdentity,
          resolveModel: resolveWriterModel,
          afterAssistantView: (requestId) => checkAssistant.viewChanged(requestId),
          assistantUserTexts: (sessionId) => checkAssistantSaid(getReadonlyDb(), sessionId),
        });
        return (req, res) => {
          const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
          if (pathname === CHRONICLE_WRITE_PATH) return writeHandler(req, res);
          return queryHandler(req, res);
        };
      },
    });

    api.registerOutboundKind({
      kind: CHRONICLE_COMMAND_KIND,
      handle: (row, context, withInboundDb) =>
        dispatchChronicleCommandScoped(row, context, withInboundDb, {
          onRetriesExhausted: (failure) => {
            const origin = api.install.runtimeBoard.publicOrigin.trim().replace(/\/+$/, '');
            return notifyChronicleIngestFailed(failure, origin ? `${origin}/runtime/problems` : null);
          },
        }),
    });

    const handoffSweep = wikiHandoffSweep({
      ready: () => workersEnabled && api.isExtensionEnabled('wiki'),
      source: () => wikiHandoffsForChronicle(api.settings),
      apply: chronicleApply,
      timezone: () => api.install.timezone,
    });
    api.registerSweepJob({
      name: 'chronicle wiki hand-off',
      failureLabel: 'Chronicle wiki hand-off pass failed',
      run: ({ now }) => handoffSweep(now),
    });

    api.registerSweepJob({
      name: 'chronicle-trace-timeout',
      failureLabel: 'Host sweep: sweepChronicleTraces failed',
      run: () => (workersEnabled ? sweepChronicleTraces() : undefined),
    });

    api.registerBoardRoute(
      chronicleConversationBoardRoute(
        {
          listConversations: () => listConversations(),
          createConversation: (_db, input) => createConversation(undefined, input),
          touchConversation: (_db, input) => touchConversation(undefined, input),
          reconstructConversation: (threadId) => reconstructConversation(threadId, api.sessions.query.chatTurns),
          submitWebMessage: async (threadId, text) => void (await submitWebMessage(threadId, text)),
          registerStream: (threadId, res) => {
            chronicleSseHub.register(threadId, res);
            res.on('close', () => chronicleSseHub.remove(threadId, res));
          },
          newThreadId: () => newId('conv'),
          now: () => new Date().toISOString(),
        },
        () => chronicleSseHub.closeAll(),
      ),
    );

    api.on('before_wake', chronicleGroundingHook());
    api.on('wake', chronicleTraceObserver);
    api.registerBoardRoute(
      chronicleCheckWriteRoute({
        apply: chronicleApply,
        assistant: { say: checkAssistant.say, end: (id) => checkAssistant.end(id) },
        recheck: (fragmentIds) => {
          const queued = requestRecheck(getWritableDb(), fragmentIds);
          kickCheckFunnel();
          return queued;
        },
      }),
    );
    api.registerBoardRoute(
      chronicleCheckAssistantRoute({
        assistant: checkAssistant,
        registerStream: (threadId, res) => {
          chronicleSseHub.register(threadId, res);
          res.on('close', () => chronicleSseHub.remove(threadId, res));
        },
      }),
    );
    api.registerBoardRoute(chronicleSummaryWriteRoute({ request: requestPanelSummary }));
    api.registerBoardRoute(
      chronicleDraftRoute({
        apply: chronicleApply,
        readLibrary: readDraftLibrary,
        bookName: draftBookName,
        configured: draftSourceConfigured,
        afterWrite: () => void draftWatcherTick().catch(() => {}),
        afterCommit: requestDraftReply,
      }),
    );
    api.declareFixedRuntimeGroups([CHRONICLE_COMPILER_GROUP_ID, CHRONICLE_CHECK_ASSISTANT_GROUP_ID]);
    api.registerCommand({ name: '/drafts', adminOnly: true, scope: 'messaging-group', handle: draftsCommand });
    api.registerBoardRoute(chronicleMemberWriteRoute({ request: requestMemberReview }));
    api.registerBoardRoute(
      chronicleWikiTopicsRoute({ topics: () => (api.isExtensionEnabled('wiki') ? wikiTopicsForEntities : null) }),
    );
    api.registerBoardRoute(
      chronicleVoiceBoardRoute(
        defaultVoiceRouteDeps({
          getConfig: () => readVoiceRuntimeConfig((key) => api.settings.get(key)),
          generateDraft: createVoiceDraftGenerator({
            apiKey: () => readVoiceRuntimeConfig((key) => api.settings.get(key)).openaiApiKey,
            model: () => api.settings.get('CHRONICLE_VOICE_DRAFT_MODEL'),
          }),
          applyChronicleWrite: chronicleApply,
        }),
      ),
    );
    api.registerBoardRoute(chronicleReadBoardRoute());
    api.contributePanel({
      id: 'chronicle.page',
      slot: 'page',
      component: 'chronicle.page',
      titleKey: 'shell.nav.chronicle',
      order: 40,
      route: { path: '/m/chronicle', boardRoute: 'chronicle reads', subtree: true },
    });
    api.contributePanel({
      id: 'chronicle.nav',
      slot: 'nav.entry',
      component: 'chronicle.nav-entry',
      titleKey: 'shell.nav.chronicle',
      order: 40,
      route: { path: '/m/chronicle/timeline' },
      placement: { after: 'sessions' },
      links: [
        { path: '/m/chronicle/timeline', titleKey: 'shell.nav.timeline' },
        { path: '/m/chronicle/chat', titleKey: 'shell.nav.chronicleChat' },
        { path: '/m/chronicle/voice', titleKey: 'shell.nav.chronicleVoice' },
        { path: '/m/chronicle/entities', titleKey: 'shell.nav.entities' },
        { path: '/m/chronicle/search', titleKey: 'chronicleStatements.search' },
        { path: '/m/chronicle/statements', titleKey: 'chronicleStatements.title' },
        { path: '/m/chronicle/fragments', titleKey: 'shell.nav.fragments' },
        { path: '/m/chronicle/drafts', titleKey: 'chronicleDrafts.titleNoBook' },
        { path: '/m/chronicle/clarifications', titleKey: 'shell.nav.clarifications' },
        { path: '/m/chronicle/system-checks', titleKey: 'shell.nav.checks' },
      ],
    });
  },
});
