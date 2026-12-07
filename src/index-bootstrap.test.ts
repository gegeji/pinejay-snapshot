import fs from 'fs';
import path from 'path';

import { describe, expect, it } from 'vitest';

const src = fs.readFileSync(path.join(__dirname, 'index.ts'), 'utf8');
const ingress = fs.readFileSync(path.join(__dirname, 'core', 'inbound', 'channel-ingress.ts'), 'utf8');

function between(start: string, end: string): string {
  const from = src.indexOf(start);
  const to = src.indexOf(end, from);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return src.slice(from, to);
}

describe('host bootstrap wiring', () => {
  it('runs extension preparation during host startup, before container runtime', () => {
    const prepare = src.indexOf("await hostServices.startPhase('prepare', preparedResources);");

    expect(prepare).toBeGreaterThan(src.indexOf('migrateGroupsToClaudeLocal();'));
    expect(prepare).toBeLessThan(src.indexOf('ensureContainerRuntimeRunning();'));
    expect(src).not.toMatch(/from '\.\/(feeds|email)\//);
    expect(src).not.toMatch(/from '\.\/(modules\/chronicle|modules\/chronicle-web|chronicle-[a-z-]+)\//);
    expect(src).not.toContain("from './chronicle-writer.js'");
  });

  it('owns the first critical listeners through the host resource runner', () => {
    const credentialProxy = between("'credential proxy'", "'realtime uplink'");

    expect(src).toContain("const credentialProxyServer = await hostResources.start(\n    'credential proxy'");
    expect(src).toContain("await hostResources.start(\n    'realtime uplink'");
    expect(src).toContain("await hostServices.startPhase('listen', hostResources);");
    expect(credentialProxy).toContain('closeHttpServer,\n  );');
    expect(src).toContain('(realtime) => realtime.close(),');
    const steps = between('const hostStop = new HostShutdownSequence(', 'const hostShutdown =');
    expect(steps).toContain('closeListeners: () => hostResources.cleanup(),');
    expect(steps).toContain('closePreparedResources: () => preparedResources.cleanup(),');
    expect(steps).toContain('closeDb,');
  });

  it('owns the Runtime Board bind through the late-start-safe listener runner and leaves Widget to its extension', () => {
    const boardStart = between('runtimeBoardServer = await hostResources.start(', "log.info('Runtime Board started'");

    expect(boardStart).toContain("'Runtime Board'");
    expect(boardStart).toContain('startRuntimeBoardServer({');
    expect(boardStart).toContain('extensionRoutes: boardRoutes,');
    expect(boardStart.indexOf('realtimeHub.closeAllSse();')).toBeLessThan(
      boardStart.indexOf('for (const route of boardRoutes) route.closeStreams?.();'),
    );
    expect(boardStart.indexOf('for (const route of boardRoutes) route.closeStreams?.();')).toBeLessThan(
      boardStart.indexOf('await board.close();'),
    );
    expect(src).not.toMatch(/widget/i);
    expect(src.indexOf("'headless renderer'")).toBeGreaterThan(-1);
    expect(src.indexOf("'headless renderer'")).toBeLessThan(src.indexOf("'credential proxy'"));
    expect(boardStart).toContain("coreProbes.push({ name: 'runtime-board'");
  });

  it('binds the core primitives to the S0-S7 sequence', () => {
    const steps = between('const hostStop = new HostShutdownSequence(', 'const hostShutdown =');
    const stopHost = between('async function stopHost(', 'async function shutdown(');

    expect(src).toContain('const backgroundWorkers = new HostResourceRunner(reportResourceStopFailure);');
    expect(src).toContain('const hostResources = new HostResourceRunner(reportResourceStopFailure);');
    expect(src).toContain('const hostShutdown = new HostShutdownOnce(() => hostStop.signal());');
    expect(stopHost).toContain('return hostStop.run();');
    expect(steps).toContain('createCoreStopSteps({');
    expect(steps).toContain('beginBackgroundStop: beginBackgroundShutdown,');
    expect(steps).toContain('stopChannelIngress: () => stopAcceptingChannelAdapters(),');
    expect(steps).toContain('stopContainers: (reason) => stopAllActiveContainers(reason),');
    expect(steps).toContain('delivery: () => deliveryPolls,');
    expect(steps).toContain('setDeliveryAdapter(null);');
    expect(steps).toContain('seal: (moment) => shutdownServices?.seal(moment),');
    expect(steps).toContain(
      'stopStaged: async (step, timeoutMs) => (await shutdownServices?.stopStaged(step, timeoutMs)) ?? true,',
    );
  });

  it('reaches feature components only through the extension registrations', () => {
    expect(src).not.toMatch(
      /from '\.\/(tts|video-transcription|browser-gateway|image-generation|eudic|qa-template|nmem|cli)\//,
    );
    expect(src).not.toMatch(/from '\.\/modules\/ops-alerts\//);
    expect(src).not.toMatch(/from '\.\/host-ops\/(backup-freshness|host-self-probe)/);
    expect(src).not.toMatch(/^import '\.\/(browser-gateway|cli)\//m);
    expect(src).not.toMatch(/^import '\.\/modules\//m);
    expect(src).toContain('...builtInHostRegistrations.containerServices.map(');
  });

  it('starts required listeners and independent workers before platform message routing opens', () => {
    const prepare = src.indexOf("await hostServices.startPhase('prepare', preparedResources);");
    const endpoint = src.indexOf("await hostServices.startPhase('listen', hostResources);");
    const webChannel = src.indexOf(
      'const webChannelInit = await initChannelAdapters(setupChannelAdapter, webChannelNames)',
    );
    const webRequired = src.indexOf('if (webChannelInit.started.length !== webChannelNames.length)');
    const requiredListeners = src.indexOf('await startRuntimeBoardListener();');
    const extensionWorkers = src.indexOf("await hostServices.startPhase('background', backgroundWorkers);");
    const deliveryAdapter = src.indexOf('setDeliveryAdapter(createChannelRegistryDeliveryAdapter({ rehearsal }));');
    const hostSweep = src.indexOf('() => startHostSweep()');
    const aggregator = src.indexOf('() => startAggregator({ tickIntervalMs: 60_000 })');
    const channels = src.indexOf('const externalChannelNames = getRegisteredChannelNames()');
    const delivery = src.indexOf('deliveryPolls = startDeliveryPolls(deliveryPolicy)');
    const replay = src.indexOf('inboundReplayPromise = replayInboundJournal(inboundRetry);');
    const ingressServices = src.indexOf("await hostServices.startPhase('ingress');");
    const publishReady = src.indexOf('publishHostReady(HOST_READY_FILE, identity,');
    const openRouting = src.indexOf('inboundStartupAdmission.openAfterReady();');

    expect(prepare).toBeGreaterThan(-1);
    expect(webChannel).toBeGreaterThan(-1);
    expect(webChannel).toBeLessThan(webRequired);
    expect(src).toContain("getRegisteredChannelNames().filter((name) => name === 'web')");
    expect(webRequired).toBeLessThan(endpoint);
    expect(endpoint).toBeGreaterThan(src.indexOf("'realtime uplink'"));
    expect(endpoint).toBeLessThan(requiredListeners);
    expect(requiredListeners).toBeLessThan(extensionWorkers);
    expect(deliveryAdapter).toBeGreaterThan(-1);
    expect(deliveryAdapter).toBeLessThan(extensionWorkers);
    for (const worker of [extensionWorkers, hostSweep, aggregator]) {
      expect(worker).toBeGreaterThan(requiredListeners);
      expect(worker).toBeLessThan(channels);
    }
    expect(channels).toBeLessThan(delivery);
    expect(delivery).toBeLessThan(replay);
    expect(replay).toBeLessThan(ingressServices);
    expect(ingressServices).toBeLessThan(publishReady);
    expect(publishReady).toBeLessThan(openRouting);
    expect(prepare).toBeLessThan(endpoint);
    expect(extensionWorkers).toBeLessThan(hostSweep);
    expect(src.indexOf("coreProbes.push({ name: 'credential-proxy'")).toBeLessThan(extensionWorkers);
    expect(src).toContain('coreProbes: () => coreProbes,');
  });

  it('journals startup messages before waiting and releases them only after ready', () => {
    const ingest = ingress.slice(ingress.indexOf('async function ingestInbound('));
    const shutdownAdmission = between('const hostStop = new HostShutdownSequence(', 'beginBackgroundStop:');

    expect(ingest.indexOf('recordInboundObservation(event, source)')).toBeLessThan(
      ingest.indexOf('await admission.waitUntilReadyOrStopped()'),
    );
    expect(ingress).toContain('waitUntilReadyOrStopped().then((ready) => {');
    expect(ingress).toContain('completeInboundWithoutRouting(platformId, threadId, message)');
    expect(src).toContain('admission: inboundStartupAdmission,');
    expect(src.indexOf('const { setupChannelAdapter } = createChannelIngress({')).toBeLessThan(
      src.indexOf('const webChannelInit = await initChannelAdapters(setupChannelAdapter, webChannelNames)'),
    );
    expect(shutdownAdmission).toContain('inboundStartupAdmission.stopForShutdown();');
    expect(shutdownAdmission.indexOf('inboundStartupAdmission.stopForShutdown();')).toBeLessThan(
      shutdownAdmission.indexOf('stopAcceptingContainerSpawns();'),
    );
  });

  it('joins boot-time inbound replay before allowing stores to close', () => {
    const startup = between(
      'inboundReplayPromise = replayInboundJournal(inboundRetry)',
      "await hostServices.startPhase('ingress');",
    );
    const steps = between('const hostStop = new HostShutdownSequence(', 'const hostShutdown =');

    expect(startup).toContain('await inboundReplayPromise;');
    expect(steps).toContain('startupReplay: () => inboundReplayPromise,');
    expect(steps).toContain('inboundReplayPromise = undefined;');
  });

  it('continues shutdown when removing the ready marker fails', () => {
    const admission = between('const hostStop = new HostShutdownSequence(', 'beginBackgroundStop:');

    expect(admission).toContain('if (hostIdentity) removeHostReadyIfOwned(HOST_READY_FILE, hostIdentity);');
    expect(admission).toContain("log.error('Failed to remove host ready file during shutdown; continuing cleanup'");
    expect(admission.indexOf('removeHostReadyIfOwned')).toBeLessThan(admission.indexOf('stopAcceptingContainerSpawns'));
    expect(admission.indexOf('stopAcceptingContainerSpawns')).toBeLessThan(
      admission.indexOf('stopAcceptingChannelAdapterStarts'),
    );
  });

  it('installs process-error logging explicitly and cleans resources before startup-failure exit', () => {
    const mainBody = between('async function main()', 'await enforceStartupBackoff();');
    const startupFailure = between('function requestStartupFailure', "process.on('SIGTERM'");

    expect(mainBody).toContain('installProcessErrorLogging();');
    expect(mainBody).toContain("log.info('NanoClaw starting')");
    expect(mainBody.indexOf('installProcessErrorLogging();')).toBeLessThan(
      mainBody.indexOf("log.info('NanoClaw starting')"),
    );
    expect(startupFailure).toContain("await stopHost('host startup failure');");
    expect(startupFailure).toContain('process.exit(1);');
    expect(startupFailure.indexOf("await stopHost('host startup failure');")).toBeLessThan(
      startupFailure.lastIndexOf('process.exit(1);'),
    );
    const shutdownAdmission = between('const hostStop = new HostShutdownSequence(', 'beginBackgroundStop:');
    expect(shutdownAdmission).toContain('stopAcceptingContainerSpawns();');
    expect(shutdownAdmission).toContain('stopAcceptingChannelAdapterStarts();');
    expect(shutdownAdmission).toContain('backgroundWorkers.stopAcceptingStarts();');
    expect(shutdownAdmission).toContain('hostResources.stopAcceptingStarts();');
    expect(src).toContain('beginBackgroundStop: beginBackgroundShutdown,');
    expect(src).toContain('requestStartupFailure(err)');
  });

  it('delegates cancellation, install binding and lock admission before any runtime resource starts', () => {
    const mainBody = src.slice(src.indexOf('async function main()'));
    const installErrorLogging = mainBody.indexOf('installProcessErrorLogging();');
    const acquireOwnership = mainBody.indexOf(
      'const ownership = acquireHostStartOwnership(DATA_DIR, HOST_LOCK_DIR, process.env.NANOCLAW_INSTALL_ID);',
    );
    const cancelledExit = mainBody.indexOf('if (ownership.cancelled)');
    const acquireLock = mainBody.indexOf('hostLock = ownership.lock;');
    const configureContainers = mainBody.indexOf('configureContainerOwnership({ installId, ledgerPath:');
    const circuitBreaker = mainBody.indexOf('await enforceStartupBackoff();');
    const database = mainBody.indexOf('const db = initDb(dbPath);');
    const runtime = mainBody.indexOf('ensureContainerRuntimeRunning();');
    const cleanup = mainBody.indexOf('const orphanCleanup = cleanupOwnedContainers({');

    for (const position of [
      installErrorLogging,
      acquireOwnership,
      cancelledExit,
      acquireLock,
      configureContainers,
      circuitBreaker,
      database,
      runtime,
      cleanup,
    ]) {
      expect(position).toBeGreaterThan(-1);
    }
    expect(installErrorLogging).toBeLessThan(acquireOwnership);
    expect(acquireOwnership).toBeLessThan(cancelledExit);
    expect(cancelledExit).toBeLessThan(acquireLock);
    expect(acquireLock).toBeLessThan(configureContainers);
    expect(configureContainers).toBeLessThan(circuitBreaker);
    expect(acquireLock).toBeLessThan(database);
    expect(acquireLock).toBeLessThan(runtime);
    expect(acquireLock).toBeLessThan(cleanup);
  });
});
