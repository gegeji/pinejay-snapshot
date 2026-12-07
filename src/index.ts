import net from 'net';
import path from 'path';

import {
  AI_EGRESS_PROXY,
  CREDENTIAL_PROXY_BIND_HOST,
  CREDENTIAL_PROXY_PORT,
  DASHBOARD_AUTH_SECRET,
  DATA_DIR,
  GROUPS_DIR,
  RUNTIME_BOARD_BIND_HOST,
  RUNTIME_BOARD_ENABLED,
  RUNTIME_BOARD_PORT,
} from './shared/config.js';
import { enforceStartupBackoff, resetCircuitBreaker } from './shared/host-ops/circuit-breaker.js';
import { installInstructionFragments, migrateGroupsToClaudeLocal } from './shared/groups-host/claude-md-compose.js';
import { installHostCommands } from './shared/host-ops/command-gate.js';
import { installTelegramCallbacks } from './core/channels/telegram-callback.js';
import {
  buildAgentGroupImage,
  configureContainerOwnership,
  lookupContainerBearer,
  lookupSharedDataContainerBearer,
  scrubLegacyContainerCredentials,
  installContainerConfigContributions,
  installContainerServices,
  setOutletRegistry,
  stopAllActiveContainers,
  stopAcceptingContainerSpawns,
  killContainer,
} from './core/container/container-runner.js';
import { markHostTurnActivity } from './core/container/container-bearers.js';
import { requestWake } from './core/container/request-wake.js';
import { validateAiEgressConfig } from './shared/credentials/ai-egress.js';
import { startCredentialProxy } from './shared/credentials/credential-proxy.js';
import { codexOauthLocalHandler } from './shared/credentials/codex-oauth-outlet.js';
import { publishDeliveryActionContributions } from './core/extension-runtime/hooks/delivery-actions.js';
import { composeDeliveryPolicy } from './core/extension-runtime/hooks/delivery-policies.js';
import { ModelConnections, setModelConnections } from './shared/credentials/model-connections.js';
import { closeDb, initDb } from './shared/db/connection.js';
import { setCutoverWorkspaceRoot } from './shared/db/group-config-cutover.js';
import { runMigrations } from './shared/db/migrations/index.js';
import { installInstructionHistory, recoverInstructionHistoryAtStartup } from './shared/config-history/service.js';
import { ensureConfigFiles } from './shared/storage/config-files.js';
import { storageRoots } from './shared/storage/roots.js';
import { compactDatabaseAtStartup, compactionRuntimeEvent } from './shared/db/compaction.js';
import { defaultEnvFile, parseEnvContent, readEnvContent } from './shared/env.js';
import { ensureContainerRuntimeRunning, resolveCredentialProxyBindHost } from './core/container/container-runtime.js';
import { ensureAgentImagesReady } from './core/container/image-readiness.js';
import { cleanupOwnedContainers, containerCleanupSucceeded } from './core/container/container-ownership.js';
import { startDeliveryPolls, setDeliveryAdapter, type DeliveryPollsHandle } from './core/delivery/delivery.js';
import { createChannelRegistryDeliveryAdapter } from './core/delivery/delivery-adapter.js';
import { installSweepExtensions, installSweepJobs, startHostSweep, stopHostSweep } from './core/host-sweep.js';
import {
  installRouterExtensions,
  installRouterPolicies,
  routeInbound,
  reconcileReplyTargetStoreFailures,
  routerHostCommands,
} from './core/router.js';
import { setFixedRuntimeGroups } from './core/use-runtime-command.js';
import { drainInFlight } from './shared/inflight-registry.js';
import { createChannelIngress } from './core/inbound/channel-ingress.js';
import { replayInboundJournal } from './core/inbound/inbound-replay.js';
import { InboundStartupAdmission } from './shared/inbound/startup-admission.js';
import { harvestHostRuntimeEvents, recordRuntimeEvent } from './shared/db/runtime-events.js';
import {
  isRehearsalMode,
  rehearsalRoots,
  rehearsalStartupRefusals,
  unmarkedRehearsalRefusal,
} from './shared/runtime/rehearsal-mode.js';
import { installProcessErrorLogging, log } from './shared/log.js';
import { closeHttpServer } from './shared/host-runtime/http-server.js';
import { publishHostReady, removeHostReadyIfOwned } from './shared/host-runtime/ready-file.js';
import { recordHostBuildStarted } from './core/runtime-board/deployments.js';
import { type HostLockHandle } from './shared/host-runtime/host-lock.js';
import { startHostControlServer } from './shared/host-runtime/host-control.js';
import { readRequiredInstallId } from './shared/installation/install-id.js';
import { acquireHostStartOwnership } from './shared/host-runtime/start-cancellation.js';
import { type HostProcessIdentity } from './shared/host-runtime/process-identity.js';
import { HostResourceRunner, type HostResourceStopFailure } from './shared/host-runtime/runner.js';
import { HostShutdownOnce } from './shared/host-runtime/shutdown-once.js';
import { HostShutdownSequence } from './shared/host-runtime/shutdown-sequence.js';
import { hostShutdownExitCode } from './shared/host-runtime/shutdown-exit.js';
import { createCoreStopSteps } from './shared/host-runtime/core-stop-steps.js';
import { startAggregator, stopAggregator } from './shared/runtime-aggregator/index.js';
import { attachRealtimeUplinkServer } from './core/runtime-board/realtime-uplink-server.js';
import { realtimeHub } from './core/runtime-board/realtime-hub.js';
import { startRuntimeBoardServer, type RuntimeBoardServer } from './core/runtime-board/server.js';
import { boardWritePlane } from './core/runtime-board/write-cli.js';
import { createPublicBoardListener } from './core/runtime-board/public-listener-auth.js';
import { resolveStartupPublicListener } from './core/runtime-board/public-access.js';
import { configureRuntimeNowInstallId } from './shared/runtime-board/now-sampler.js';
import { installRegisteredEventKinds } from './core/runtime-board/recovery-registry.js';
import { HeadlessRenderer } from './shared/headless-render/renderer.js';
import { reconcileStaleContainerStatus } from './shared/db/sessions.js';

import * as answers from './core/extension-runtime/hooks/response-handlers.js';
import { buildApprovalActionTables } from './core/extension-runtime/hooks/approval-actions.js';
import * as routerHooks from './core/extension-runtime/hooks/router.js';
import { installHostHooks } from './core/extension-runtime/hooks/host-hooks.js';
import { installOutboundKindHooks } from './core/extension-runtime/hooks/outbound-kinds.js';
import { installChannelSendMethodHooks } from './core/extension-runtime/hooks/channels.js';
import { composeSweepExtensions } from './core/extension-runtime/hooks/sweep.js';
import { builtInHostRegistrations } from './core/extension-runtime/built-in-registrations.js';
import { installHostCapabilities } from './core/extension-runtime/delegated-capabilities.js';
import { hostCapabilityWiring } from './core/extension-runtime/host-capability-wiring.js';
import { installHostExtensionEventSink } from './core/extension-runtime/compose.js';
import { createHostCapabilities, sessionWake } from './shared/extension-host/host-capabilities.js';
import { readHostSetting } from './shared/extension-host/host-settings.js';
import { HostServiceSupervisor } from './core/extension-runtime/host-services.js';
import { cliSocketHostService, installCliRegistrations } from './core/cli/index.js';
import type { HostServiceProbe } from './shared/contracts/host-service.js';
import { publishApprovalActions } from './core/approvals/primitive.js';
import './core/channels/index.js';

import {
  initChannelAdapters,
  stopAcceptingChannelAdapterStarts,
  stopAcceptingChannelAdapters,
  teardownChannelAdapters,
  getRegisteredChannelNames,
  installExtensionChannels,
} from './shared/channels/channel-registry.js';

let deliveryPolls: DeliveryPollsHandle | undefined;
let inboundReplayPromise: Promise<void> | undefined;

const reportResourceStopFailure = ({ name, error }: { name: string; error: unknown }) => {
  log.error('Host resource stop failed; continuing cleanup', { name, err: error });
};
const backgroundWorkers = new HostResourceRunner(reportResourceStopFailure);
const hostResources = new HostResourceRunner(reportResourceStopFailure);
const preparedResources = new HostResourceRunner(reportResourceStopFailure);
let backgroundStopPromise: Promise<readonly HostResourceStopFailure[]> | undefined;
const HOST_READY_FILE = path.join(DATA_DIR, 'host-ready.json');
const HOST_LOCK_DIR = path.join(DATA_DIR, 'host-runtime.lock');
const HOST_CONTROL_SOCKET = path.join(HOST_LOCK_DIR, 'control.sock');
const INSTALL_ID_FILE = path.join(DATA_DIR, 'install-id');
const STARTED_CONTAINER_LEDGER = path.join(DATA_DIR, 'started-containers.json');
let hostIdentity: HostProcessIdentity | undefined;
let hostLock: HostLockHandle | undefined;
const inboundStartupAdmission = new InboundStartupAdmission();

function beginBackgroundShutdown(): Promise<readonly HostResourceStopFailure[]> {
  backgroundStopPromise ??= backgroundWorkers.stopAllThenWait();
  return backgroundStopPromise;
}

let shutdownServices: HostServiceSupervisor | undefined;
let stopReason = 'host stop';
const hostStop = new HostShutdownSequence(
  createCoreStopSteps({
    log,
    reason: () => stopReason,
    closeAdmission: () => {
      try {
        if (hostIdentity) removeHostReadyIfOwned(HOST_READY_FILE, hostIdentity);
      } catch (err) {
        log.error('Failed to remove host ready file during shutdown; continuing cleanup', { err });
      }
      inboundStartupAdmission.stopForShutdown();
      stopAcceptingContainerSpawns();
      stopAcceptingChannelAdapterStarts();
      backgroundWorkers.stopAcceptingStarts();
      hostResources.stopAcceptingStarts();
    },
    beginBackgroundStop: beginBackgroundShutdown,
    stopInboundAdmission: () => inboundStartupAdmission.stopForShutdown(),
    stopChannelIngress: () => stopAcceptingChannelAdapters(),
    drainInFlight,
    startupReplay: () => inboundReplayPromise,
    clearStartupReplay: () => {
      inboundReplayPromise = undefined;
    },
    stopContainers: (reason) => stopAllActiveContainers(reason),
    delivery: () => deliveryPolls,
    releaseDelivery: () => {
      deliveryPolls = undefined;
      setDeliveryAdapter(null);
    },
    teardownChannels: () => teardownChannelAdapters(),
    closeListeners: () => hostResources.cleanup(),
    closePreparedResources: () => preparedResources.cleanup(),
    closeDb,
  }),
  {
    seal: (moment) => shutdownServices?.seal(moment),
    stopStaged: async (step, timeoutMs) => (await shutdownServices?.stopStaged(step, timeoutMs)) ?? true,
  },
  (name, err) => log.error('Shutdown step failed; continuing with remaining cleanup', { name, err }),
);
const hostShutdown = new HostShutdownOnce(() => hostStop.signal());

async function main(): Promise<void> {
  let runtimeBoardServer: RuntimeBoardServer | undefined;
  installProcessErrorLogging();
  const unmarked = unmarkedRehearsalRefusal();
  if (unmarked) throw new Error(`Host refused to start: ${unmarked}`);
  const rehearsal = isRehearsalMode();
  if (rehearsal) {
    const declared = rehearsalRoots();
    const refusals = declared
      ? rehearsalStartupRefusals({
          roots: declared,
          envFileKeys: parseEnvContent(readEnvContent()),
          processEnv: process.env,
        })
      : ['storage-roots.json disappeared after rehearsal mode was read'];
    if (refusals.length > 0) {
      throw new Error(`Rehearsal Host refused to start:\n- ${refusals.join('\n- ')}`);
    }
    log.warn('Rehearsal mode: channels, outbound sends, scheduled external work and the memory service are closed');
  }
  net.setDefaultAutoSelectFamilyAttemptTimeout(2500);
  const ownership = acquireHostStartOwnership(DATA_DIR, HOST_LOCK_DIR, process.env.NANOCLAW_INSTALL_ID);
  if (ownership.cancelled) {
    log.warn(
      ownership.stage === 'before-install-binding'
        ? 'Host start was cancelled before installation identity binding'
        : 'Host start was cancelled at installation lock acquisition',
    );
    return;
  }
  const { installId, identity } = ownership;
  hostLock = ownership.lock;
  hostIdentity = identity;
  configureRuntimeNowInstallId(installId);
  await hostResources.start(
    'Host lifecycle control',
    () => startHostControlServer(HOST_CONTROL_SOCKET, identity, () => requestShutdown('control request', true)),
    (server) => server.close(),
  );
  configureContainerOwnership({ installId, ledgerPath: STARTED_CONTAINER_LEDGER });
  log.info('NanoClaw starting');

  await enforceStartupBackoff();

  const roots = storageRoots();
  const seededConfigFiles = ensureConfigFiles(roots);
  log.info('Storage roots ready', {
    codeRoot: roots.codeRoot,
    configRoot: roots.configRoot,
    seeded: seededConfigFiles,
  });

  const dbPath = path.join(DATA_DIR, 'v2.db');
  const db = initDb(dbPath);
  setCutoverWorkspaceRoot(GROUPS_DIR);
  runMigrations(db);
  const compaction = compactDatabaseAtStartup(db, dbPath);
  const compactionEvent = compactionRuntimeEvent('v2.db', compaction);
  if (compactionEvent) {
    recordRuntimeEvent(compactionEvent);
    log.info('Central DB compaction', { ...compaction });
  }
  reconcileReplyTargetStoreFailures();
  log.info('Central DB ready', { path: dbPath });

  installInstructionHistory();
  recoverInstructionHistoryAtStartup();

  const recordHostEvent = (event: unknown) => recordRuntimeEvent(event as Parameters<typeof recordRuntimeEvent>[0]);
  installHostExtensionEventSink(recordHostEvent);
  const headlessRenderer = await hostResources.start(
    'headless renderer',
    () => new HeadlessRenderer({ chromiumPath: readHostSetting('NANOCLAW_CHROMIUM_PATH') }),
    (renderer) => renderer.shutdown(),
  );
  installHostCapabilities(
    createHostCapabilities({
      wake: sessionWake(requestWake),
      stop: killContainer,
      boardSignal: (type) => realtimeHub.publish({ topic: 'board', type, payload: null }),
      renderer: headlessRenderer,
      ...hostCapabilityWiring(),
    }),
  );
  const coreProbes: HostServiceProbe[] = [];
  const hostServices = (shutdownServices = new HostServiceSupervisor(builtInHostRegistrations.services, {
    context: { rehearsal },
    recordEvent: recordHostEvent,
    log,
    coreServices: [cliSocketHostService(DATA_DIR)],
    coreProbes: () => coreProbes,
  }));
  installContainerServices(builtInHostRegistrations.containerServices.map((entry) => entry.service));
  installExtensionChannels(builtInHostRegistrations);
  installContainerConfigContributions(builtInHostRegistrations.containerConfigs.map((entry) => entry.contribution));
  installInstructionFragments(builtInHostRegistrations.instructionFragments.map((entry) => entry.contribution));
  installRegisteredEventKinds(builtInHostRegistrations.eventKinds);
  installCliRegistrations(builtInHostRegistrations, boardWritePlane(builtInHostRegistrations).cli);
  installSweepJobs(
    builtInHostRegistrations.sweepJobs.map((entry) => ({
      ...entry.job,
      name: `${entry.extensionId}/${entry.job.name}`,
    })),
  );
  const boardRoutes = builtInHostRegistrations.boardRoutes.map((entry) => entry.route);
  const ext = builtInHostRegistrations;
  const deliveryActionCatalog = publishDeliveryActionContributions(ext.deliveryActions, ext.disabled);
  const deliveryPolicy = composeDeliveryPolicy(ext, { recordRuntimeEvent });
  const routerExtensions = routerHooks.composeRouterExtensions(ext.routerExtensions);
  installRouterExtensions(routerExtensions);
  installHostHooks(recordHostEvent, ext);
  installOutboundKindHooks(ext);
  installChannelSendMethodHooks(recordHostEvent, ext);
  installRouterPolicies(routerHooks.composeRouterPolicies(ext.routerPolicies));
  installHostCommands([...routerHostCommands, ...builtInHostRegistrations.commands.map((entry) => entry.command)]);
  setFixedRuntimeGroups(builtInHostRegistrations.fixedRuntimeGroupIds);
  installTelegramCallbacks(builtInHostRegistrations.channelCallbacks.map((entry) => entry.callback));
  installSweepExtensions(composeSweepExtensions(ext.sweepPhases));

  const composedApprovals = buildApprovalActionTables(ext.approvalActions);
  publishApprovalActions({ handlers: composedApprovals.handlers, handledValues: composedApprovals.handledValues });
  const approvalActionCatalog = composedApprovals.catalog;
  log.info('Approval action table ready', {
    actionCount: approvalActionCatalog.actionCount,
    componentCount: approvalActionCatalog.componentCount,
    components: approvalActionCatalog.components,
  });
  log.info('Delivery action catalog ready', {
    actionCount: deliveryActionCatalog.actionCount,
    componentCount: deliveryActionCatalog.componentCount,
    components: deliveryActionCatalog.components,
  });

  migrateGroupsToClaudeLocal();

  await hostServices.startPhase('prepare', preparedResources);

  ensureContainerRuntimeRunning();
  await ensureAgentImagesReady(buildAgentGroupImage);
  harvestHostRuntimeEvents(DATA_DIR);
  const orphanCleanup = cleanupOwnedContainers({ installId, ledgerPath: STARTED_CONTAINER_LEDGER });
  if (!containerCleanupSucceeded(orphanCleanup)) {
    throw new Error(`Could not prove old agent containers stopped: ${JSON.stringify(orphanCleanup)}`);
  }
  scrubLegacyContainerCredentials();
  const staleReset = reconcileStaleContainerStatus();
  if (staleReset > 0) {
    log.info('Reset stale container_status running/idle → stopped at boot', { count: staleReset });
  }

  const modelConnections = new ModelConnections({
    db,
    credentialFile: defaultEnvFile(),
    stateRoot: DATA_DIR,
    baseEnv: { ...process.env },
    onChange: setOutletRegistry,
  });
  setModelConnections(modelConnections);
  const { setupChannelAdapter, retry: inboundRetry } = createChannelIngress({
    admission: inboundStartupAdmission,
    route: routeInbound,
    runTransaction: (work) => db.transaction(work)(),
    dispatchResponse: answers.createResponseDispatcher(answers.composeHostResponseChain(ext.responseHandlers)),
  });
  const webChannelNames = getRegisteredChannelNames().filter((name) => name === 'web');
  const webChannelInit = await initChannelAdapters(setupChannelAdapter, webChannelNames);
  if (webChannelInit.failed.length > 0) {
    throw new AggregateError(
      webChannelInit.failed.map((item) => item.error),
      'The Runtime Board web channel failed to initialize',
    );
  }
  if (webChannelInit.started.length !== webChannelNames.length) {
    throw new Error('The Runtime Board web channel did not start');
  }

  const credentialProxyBindHost = resolveCredentialProxyBindHost(CREDENTIAL_PROXY_BIND_HOST);
  validateAiEgressConfig(AI_EGRESS_PROXY);
  const credentialProxyServer = await hostResources.start(
    'credential proxy',
    () =>
      startCredentialProxy(CREDENTIAL_PROXY_PORT, credentialProxyBindHost, {
        getConfiguration: modelConnections.snapshot,
        aiEgressProxy: AI_EGRESS_PROXY,
        onBearerActivity: markHostTurnActivity,
        resolveBearerIdentity: (bearer) => lookupContainerBearer(bearer),
        localHandlers: [
          codexOauthLocalHandler({
            stateRoot: DATA_DIR,
            isAuthorized: (bearer) => lookupContainerBearer(bearer) !== null,
            aiEgressProxy: AI_EGRESS_PROXY,
            onActivity: markHostTurnActivity,
          }),
          ...builtInHostRegistrations.containerServices.map(({ service }) => ({
            pathPrefix: service.pathPrefix,
            handler: service.createHandler({
              resolveBearerIdentity: (bearer) => lookupContainerBearer(bearer),
            }),
          })),
        ],
      }),
    closeHttpServer,
  );
  coreProbes.push({ name: 'credential-proxy', host: '127.0.0.1', port: CREDENTIAL_PROXY_PORT });

  await hostResources.start(
    'realtime uplink',
    () =>
      attachRealtimeUplinkServer(credentialProxyServer, {
        resolveIdentity: (bearer) => lookupSharedDataContainerBearer(bearer),
      }),
    (realtime) => realtime.close(),
  );

  await hostServices.startPhase('listen', hostResources);

  await startRuntimeBoardListener();

  setDeliveryAdapter(createChannelRegistryDeliveryAdapter({ rehearsal }));
  await hostServices.startPhase('background', backgroundWorkers);

  await backgroundWorkers.start(
    'host sweep',
    () => startHostSweep(),
    () => stopHostSweep(),
  );
  log.info('Host sweep started');

  await backgroundWorkers.start(
    'runtime aggregator',
    () => startAggregator({ tickIntervalMs: 60_000 }),
    () => stopAggregator(),
  );
  log.info('Runtime aggregator started');

  async function startRuntimeBoardListener(): Promise<void> {
    if (RUNTIME_BOARD_ENABLED) {
      const publicListenerConfig = resolveStartupPublicListener(RUNTIME_BOARD_PORT);
      const publicListener = publicListenerConfig
        ? createPublicBoardListener(publicListenerConfig, DASHBOARD_AUTH_SECRET)
        : null;
      runtimeBoardServer = await hostResources.start(
        'Runtime Board',
        () =>
          startRuntimeBoardServer({
            host: RUNTIME_BOARD_BIND_HOST,
            port: RUNTIME_BOARD_PORT,
            webDistDir: path.resolve(process.cwd(), 'web', 'dist'),
            publicListener: publicListener ?? undefined,
            extensionRoutes: boardRoutes,
            extensionRouteModules: new Map(
              builtInHostRegistrations.boardRoutes.map((entry) => [entry.route, entry.extensionId]),
            ),
            writeRouter: boardWritePlane(builtInHostRegistrations).router,
            sessionEvidenceReaders: builtInHostRegistrations.sessionEvidenceReaders,
            panelContributions: builtInHostRegistrations.panelContributions,
          }),
        async (board) => {
          realtimeHub.closeAllSse();
          for (const route of boardRoutes) route.closeStreams?.();
          await board.close();
        },
      );
      coreProbes.push({ name: 'runtime-board', host: '127.0.0.1', port: RUNTIME_BOARD_PORT });
      log.info('Runtime Board started', {
        url: `${runtimeBoardServer.url}/runtime/`,
        publicOrigin: publicListener?.origin.origin ?? null,
        publicListenerUrl: runtimeBoardServer.publicListenerUrl ?? null,
      });
    }
  }

  const externalChannelNames = getRegisteredChannelNames().filter(
    (name) => name !== 'web' && (!rehearsal || name === 'cli'),
  );
  const channelInit = await initChannelAdapters(setupChannelAdapter, externalChannelNames);
  const startedUserIngress = channelInit.started.filter((name) => name !== 'cli' && name !== 'web');
  log.info('Channel adapter initialization complete', {
    started: channelInit.started,
    skipped: channelInit.skipped,
    failed: channelInit.failed.map((item) => item.channel),
  });
  if (channelInit.failed.length > 0 && startedUserIngress.length === 0) {
    throw new AggregateError(
      channelInit.failed.map((item) => item.error),
      `All configured user-facing channel adapters failed: ${channelInit.failed.map((item) => item.channel).join(', ')}`,
    );
  }

  deliveryPolls = startDeliveryPolls(deliveryPolicy);
  log.info('Delivery polls started');

  if (rehearsal) {
    log.info('Rehearsal: inbound journal replay skipped');
  } else {
    inboundReplayPromise = replayInboundJournal(inboundRetry);
    try {
      await inboundReplayPromise;
    } finally {
      inboundReplayPromise = undefined;
    }
  }

  await hostServices.startPhase('ingress');

  if (readRequiredInstallId(INSTALL_ID_FILE) !== identity.installId) {
    throw new Error('NanoClaw install id changed while the Host was starting');
  }
  publishHostReady(HOST_READY_FILE, identity, { runtimeBoardEnabled: RUNTIME_BOARD_ENABLED });
  inboundStartupAdmission.openAfterReady();
  recordHostBuildStarted();
  log.info('NanoClaw running');
}

async function stopHost(reason: string): Promise<boolean> {
  stopReason = reason;
  return hostStop.run();
}

async function shutdown(signal: string, operatorStop = false): Promise<void> {
  log.info('Shutdown signal received', { signal });
  let clean = false;
  try {
    clean = await stopHost(`host ${signal}`);
  } finally {
    resetCircuitBreaker();
    process.exit(hostShutdownExitCode(clean, operatorStop));
  }
}

function requestShutdown(signal: string, operatorStop = false): Promise<void> {
  return hostShutdown.request(() => shutdown(signal, operatorStop));
}

function requestStartupFailure(error: unknown): Promise<void> {
  if (!hostIdentity || !hostLock) {
    log.fatal('Startup failed before the Host acquired installation ownership', { err: error });
    process.exit(1);
  }
  return hostShutdown.request(async () => {
    log.fatal('Startup failed', { err: error });
    try {
      await stopHost('host startup failure');
    } finally {
      process.exit(1);
    }
  });
}

process.on('SIGTERM', () => void requestShutdown('SIGTERM'));
process.on('SIGINT', () => void requestShutdown('SIGINT'));

void main().catch((err) => requestStartupFailure(err));
