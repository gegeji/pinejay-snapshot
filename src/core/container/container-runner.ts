import { noticeCopy } from '../../shared/notifications/notice-copy.js';
import { ChildProcess, execFile, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';

import {
  containerServiceForwardedEnv,
  containerSharedDataAllowed,
  containerServiceGroupIds,
  containerServiceServesGroup,
  type ContainerConfigContribution,
  type ContainerService,
} from '../../shared/contracts/host-service.js';

import {
  AI_EGRESS_PROXY,
  CONTAINER_IMAGE,
  CREDENTIAL_PROXY_PORT,
  DATA_DIR,
  GROUPS_DIR,
  TIMEZONE,
  UNAVAILABLE_CAPABILITIES,
} from '../../shared/config.js';
import { buildSpawnConfig, writeSessionContainerConfig } from './container-config.js';
import { getAgentGroupImageTag, setAgentGroupImageTag } from '../../shared/db/agent-group-images.js';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import { aiEgressContainerEnv, aiEgressHostPinArgs } from '../../shared/credentials/ai-egress.js';
import {
  CONTAINER_RUNTIME_BIN,
  forceKillBackingRuntime,
  forceKillBackingRuntimeAsync,
  getCredentialProxyContainerHost,
  hostGatewayArgs,
  hostUserArgs,
  listNanoclawRuntimeContainerNames,
  readonlyMountArgs,
  stopContainer,
  stopContainerAsync,
  stopContainersUsingSessionPath,
  writableMountArgs,
} from './container-runtime.js';
import {
  containerInstallLabel,
  containerCreationReceiptPath,
  createOwnedContainerName,
  reconcileContainerCreation,
  recordContainerBeforeSpawn,
  recordContainerRuntimeObserved,
  recordContainerSpawnNotStarted,
  recordContainerWrapperFinished,
  type ContainerCreationToken,
} from './container-ownership.js';
import { AGENT_INSTRUCTIONS_DIR } from '../../shared/groups-host/agent-instruction-files.js';
import { composeGroupClaudeMd } from '../../shared/groups-host/claude-md-compose.js';
import { reportInstructionToolGaps } from './instruction-tool-mentions.js';
import {
  planGlobalReadonlyMounts,
  planProductCodeMounts,
  planProviderCredentialMounts,
  planWorkspaceMounts,
  validateMountPlan,
  type PlannedMount,
} from './mount-planner.js';
import { withPreviewEnv } from './spawn-config.js';
import { protocolFamilyForProvider } from './provider-family.js';
import { stopTypingRefresh } from '../typing/typing-refresh.js';
import { hostPluginDirectory, syncSessionSkillSymlinks } from './skill-symlinks.js';
import { countLeftoverAcksBeforeSpawn } from './leftover-acks.js';
import {
  applyRuntimeRouteToConfig,
  resolveRuntimeRoute,
  RuntimeRouteConfigurationError,
  channelRuntime,
  routeAuth,
  type ResolvedRuntimeRoute,
  type RuntimeAuth,
} from '../../shared/groups-host/runtime-routes.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { checkRouteCanStart, setOutletRegistry } from './runtime-route-check.js';
import { resolveGroupFolderPath } from '../../shared/groups-host/group-folder.js';
import { log } from '../../shared/log.js';
import { validateAdditionalMounts } from '../../shared/mount-security/index.js';
import '../../shared/providers/index.js';
import {
  getProviderContainerConfig,
  type ProviderContainerContribution,
  type VolumeMount,
} from '../../shared/providers/provider-container-registry.js';
import { scrubAllClaudeOauthCredentials, scrubClaudeOauthCredential } from '../../shared/providers/claude.js';
import { CODEX_OAUTH_OUTLET, removeLegacySessionCodexLogins } from '../../shared/providers/codex-home.js';
import {
  initSessionFolder,
  inspectSessionContainerDrain,
  markContainerRunning,
  markContainerStopped,
  openInboundDb,
  sessionDir,
  writeOutboundDirect,
  writeSessionRouting,
} from '../session/session-manager.js';
import { writeDestinations } from '../destinations/write-destinations.js';
import { markMessagePaused } from '../../shared/db/session-db.js';
import type { AgentGroup, ContainerBearerIdentity, Session } from '../../shared/types.js';
import { lookupContainerBearer, registerContainerBearer, unregisterContainerBearer } from './container-bearers.js';

const execFileAsync = promisify(execFile);
const IMAGE_BUILD_MAX_BUFFER = 8 * 1024 * 1024;

type RuntimeIdentity = { incarnationId: string; startedAt: string };
type ActiveContainer = {
  process: ChildProcess;
  containerName: string;
  creationToken: ContainerCreationToken;
  agentGroupId: string;
  spawnConfirmed: boolean;
  spawnFailed: boolean;
  wrapperClosed: boolean;
  runtimeObserved: boolean;
} & RuntimeIdentity;

const activeContainers = new Map<string, ActiveContainer>();

interface ContainerOwnershipContext {
  installId: string;
  ledgerPath: string;
}

let containerOwnershipContext: ContainerOwnershipContext | undefined;

export function configureContainerOwnership(context: ContainerOwnershipContext): void {
  containerInstallLabel(context.installId);
  if (containerOwnershipContext && containerOwnershipContext.installId !== context.installId) {
    throw new Error('Container ownership is already configured for a different installation');
  }
  containerOwnershipContext = { ...context };
}

export function containerOwnershipInstallId(): string {
  return requireContainerOwnership().installId;
}

function requireContainerOwnership(): ContainerOwnershipContext {
  if (!containerOwnershipContext) {
    throw new Error('Container ownership must be configured before an agent container can start');
  }
  return containerOwnershipContext;
}

const CREATION_OBSERVATION_POLL_MS = 100;

function reconcileRecordedCreation(active: ActiveContainer, context: ContainerOwnershipContext): void {
  const result = reconcileContainerCreation(context.installId, context.ledgerPath, active.creationToken);
  if (result.errors.length > 0) {
    log.error('Could not reconcile the durable container-creation record', {
      containerName: active.containerName,
      state: result.state,
      errors: result.errors,
    });
  }
}

function observeCreatedRuntimeObject(active: ActiveContainer, context: ContainerOwnershipContext): void {
  if (active.runtimeObserved || active.wrapperClosed || active.spawnFailed) return;
  void listNanoclawRuntimeContainerNames(context.installId)
    .then((names) => {
      if (!names.includes(active.containerName)) return;
      recordContainerRuntimeObserved(context.installId, context.ledgerPath, active.creationToken);
      active.runtimeObserved = true;
      if (active.wrapperClosed) reconcileRecordedCreation(active, context);
    })
    .catch((err) => {
      log.warn('Could not sample the new container object; durable reservation retained', {
        containerName: active.containerName,
        err,
      });
    })
    .finally(() => {
      if (!active.runtimeObserved && !active.wrapperClosed && !active.spawnFailed) {
        setTimeout(() => observeCreatedRuntimeObject(active, context), CREATION_OBSERVATION_POLL_MS).unref();
      }
    });
}

export function listActiveContainerSessions(): Array<{
  sessionId: string;
  containerName: string;
  agentGroupId: string;
}> {
  return Array.from(activeContainers.entries()).map(([sessionId, c]) => ({
    sessionId,
    containerName: c.containerName,
    agentGroupId: c.agentGroupId,
  }));
}

const intentionalKills = new Map<string, { reason: string; at: number }>();

const INTENTIONAL_KILL_LEAK_CEILING_MS = 6 * 60 * 60 * 1000;

function consumeIntentionalKill(containerName: string): string | undefined {
  const entry = intentionalKills.get(containerName);
  if (!entry) return undefined;
  intentionalKills.delete(containerName);
  return entry.reason;
}

function sweepLeakedIntentionalKills(now: number): void {
  for (const [name, entry] of intentionalKills) {
    if (now - entry.at > INTENTIONAL_KILL_LEAK_CEILING_MS) intentionalKills.delete(name);
  }
}

export { lookupContainerBearer } from './container-bearers.js';

export function lookupSharedDataContainerBearer(bearer: string): ContainerBearerIdentity | null {
  const identity = lookupContainerBearer(bearer);
  return identity && containerSharedDataAllowed(containerConfigContributions, identity.agentGroupId) ? identity : null;
}

export { setOutletRegistry };

let containerServices: readonly ContainerService[] = Object.freeze([]);

export function installContainerServices(services: readonly ContainerService[]): void {
  containerServices = Object.freeze([...services]);
}

let containerConfigContributions: readonly ContainerConfigContribution[] = Object.freeze([]);

export function installContainerConfigContributions(contributions: readonly ContainerConfigContribution[]): void {
  containerConfigContributions = Object.freeze([...contributions]);
}

export function isTrustedTimeoutTool(tool: string): boolean {
  return tool === 'Bash' || containerConfigContributions.some((entry) => entry.trustedTimeoutTools?.includes(tool));
}

function applyContainerMcpServers(
  config: import('./container-config.js').ContainerConfig,
  session: Session,
  provider: string,
): void {
  const sharedDataAllowed = containerSharedDataAllowed(containerConfigContributions, session.agent_group_id);
  for (const contribution of containerConfigContributions) {
    contribution.mcpServers?.({ session, provider, sharedDataAllowed, config });
  }
}

const wakePromises = new Map<string, Promise<boolean>>();

const SPAWN_FAILED_EVENT_AFTER = 3;
const SPAWN_FAILED_EVENT_INTERVAL_MS = 60 * 60 * 1000;
const spawnFailureStreaks = new Map<string, { count: number; firstFailedAt: string; lastRecordedAt: number | null }>();

function recordSpawnFailure(session: Session, err: unknown): void {
  const now = Date.now();
  const streak = spawnFailureStreaks.get(session.id) ?? {
    count: 0,
    firstFailedAt: new Date(now).toISOString(),
    lastRecordedAt: null,
  };
  streak.count += 1;
  spawnFailureStreaks.set(session.id, streak);
  if (streak.count < SPAWN_FAILED_EVENT_AFTER) return;
  if (streak.lastRecordedAt !== null && now - streak.lastRecordedAt < SPAWN_FAILED_EVENT_INTERVAL_MS) return;
  streak.lastRecordedAt = now;
  recordRuntimeEvent({
    severity: 'error',
    summary: 'Container keeps failing to start; host-sweep is retrying',
    agentGroupId: session.agent_group_id,
    sessionId: session.id,
    detail: {
      kind: 'container.spawn-failed',
      operation: 'wake',
      error: err instanceof Error ? err.message : String(err),
      consecutiveFailures: streak.count,
      firstFailedAt: streak.firstFailedAt,
    },
  });
}
let testBuildContainerArgsForSpawn: typeof buildContainerArgs | undefined;

type ActiveTurnInspection = 'active' | 'idle' | 'unknown';
interface ContainerDrainInspection {
  turn: ActiveTurnInspection;
  quiesced: boolean;
}
let testActiveTurnInspector: ((sessionId: string, incarnationId: string) => ContainerDrainInspection) | undefined;

let acceptingContainerSpawns = true;
let containerSpawnAdmissionGeneration = 0;

type ContainerSpawnAdmission = number;

class ContainerSpawnAdmissionClosedError extends Error {
  constructor() {
    super('Container spawn admission is closed');
    this.name = 'ContainerSpawnAdmissionClosedError';
  }
}

function takeContainerSpawnAdmission(): ContainerSpawnAdmission | null {
  return acceptingContainerSpawns ? containerSpawnAdmissionGeneration : null;
}

function assertContainerSpawnAdmitted(admission: ContainerSpawnAdmission): void {
  if (!acceptingContainerSpawns || admission !== containerSpawnAdmissionGeneration) {
    throw new ContainerSpawnAdmissionClosedError();
  }
}

export function stopAcceptingContainerSpawns(): void {
  if (!acceptingContainerSpawns) return;
  acceptingContainerSpawns = false;
  containerSpawnAdmissionGeneration += 1;
}

export function _testOnlyResetContainerSpawnAdmission(): void {
  acceptingContainerSpawns = true;
  containerSpawnAdmissionGeneration += 1;
}

export function _testOnlySetBuildContainerArgsForSpawn(replacement: typeof buildContainerArgs | undefined): void {
  testBuildContainerArgsForSpawn = replacement;
}

export function _testOnlySetActiveTurnInspector(
  replacement: ((sessionId: string, incarnationId: string) => ContainerDrainInspection) | undefined,
): void {
  testActiveTurnInspector = replacement;
}

export function getActiveContainerCount(): number {
  return activeContainers.size;
}

export function isContainerRunning(sessionId: string): boolean {
  return activeContainers.has(sessionId);
}

export function getActiveContainerIncarnation(sessionId: string): string | null {
  return activeContainers.get(sessionId)?.incarnationId ?? null;
}

export function getActiveContainerStartedAt(sessionId: string): number | null {
  const startedAt = activeContainers.get(sessionId)?.startedAt;
  if (!startedAt) return null;
  const ms = Date.parse(startedAt);
  return Number.isFinite(ms) ? ms : null;
}

export function generateIncarnationId(): string {
  return newId('inc');
}

export function wakeContainer(session: Session): Promise<boolean> {
  const admission = takeContainerSpawnAdmission();
  if (admission === null) {
    log.info('Container wake deferred because host shutdown has started', { sessionId: session.id });
    return Promise.resolve(false);
  }
  const active = activeContainers.get(session.id);
  if (active) {
    syncRunningContainerSkillDiscovery(session);
    try {
      stopContainersUsingSessionPath(
        sessionDir(session.agent_group_id, session.id),
        requireContainerOwnership().installId,
        active.containerName,
      );
    } catch (err) {
      log.error('Container wake refused because duplicate-session cleanup was not proved', {
        sessionId: session.id,
        err,
      });
      return Promise.resolve(false);
    }
    log.debug('Container already running', { sessionId: session.id });
    return Promise.resolve(true);
  }
  const existing = wakePromises.get(session.id);
  if (existing) {
    log.debug('Container wake already in-flight — joining existing promise', { sessionId: session.id });
    return existing;
  }
  const promise = spawnContainer(session, admission)
    .then(() => {
      spawnFailureStreaks.delete(session.id);
      return true as boolean;
    })
    .catch((err) => {
      if (err instanceof ContainerSpawnAdmissionClosedError) {
        log.info('Container wake deferred because host shutdown started during spawn preparation', {
          sessionId: session.id,
        });
        return false as boolean;
      }
      if (err instanceof RuntimeRouteConfigurationError) {
        handleRuntimeRouteFailure(session, err);
        return false as boolean;
      }
      log.warn('wakeContainer failed — host-sweep will retry', { sessionId: session.id, err });
      recordSpawnFailure(session, err);
      return false as boolean;
    })
    .finally(() => {
      wakePromises.delete(session.id);
    });
  wakePromises.set(session.id, promise);
  return promise;
}

function handleRuntimeRouteFailure(session: Session, error: RuntimeRouteConfigurationError): void {
  let blockedMessageCount = 0;
  try {
    const inDb = openInboundDb(session.agent_group_id, session.id);
    try {
      const rows = inDb
        .prepare(
          `SELECT id, platform_id, channel_type, thread_id
             FROM messages_in
            WHERE status = 'pending'
              AND trigger = 1
              AND (process_after IS NULL OR datetime(process_after) <= datetime('now'))
            ORDER BY seq ASC`,
        )
        .all() as Array<{
        id: string;
        platform_id: string | null;
        channel_type: string | null;
        thread_id: string | null;
      }>;
      blockedMessageCount = rows.length;
      for (const row of rows) markMessagePaused(inDb, row.id);

      const reply = rows.find((row) => row.platform_id && row.channel_type);
      if (reply) {
        writeOutboundDirect(session.agent_group_id, session.id, {
          id: newId('runtime-route-error'),
          kind: 'chat',
          platformId: reply.platform_id,
          channelType: reply.channel_type,
          threadId: reply.thread_id,
          inReplyTo: reply.id,
          content: JSON.stringify({
            text: noticeCopy.routeConfigError,
          }),
        });
      }
    } finally {
      inDb.close();
    }
  } catch (handlingError) {
    log.error('Could not park messages after runtime route validation failed', {
      sessionId: session.id,
      routeError: error,
      handlingError,
    });
  }

  recordRuntimeEvent({
    severity: 'error',
    summary: 'Runtime route invalid; container spawn refused',
    agentGroupId: session.agent_group_id,
    sessionId: session.id,
    detail: {
      kind: 'runtime.route-invalid',
      routeId: error.routeId,
      runtime: error.runtime,
      operation: 'resolve-before-spawn',
      error: `${error.message}\n${error.stack ?? ''}`,
      blockedMessageCount,
    },
  });
}

async function spawnContainer(session: Session, admission: ContainerSpawnAdmission): Promise<void> {
  const agentGroup = getAgentGroup(session.agent_group_id);
  if (!agentGroup) {
    log.error('Agent group not found', {
      agentGroupId: session.agent_group_id,
      sessionId: session.id,
    });
    return;
  }

  for (const entry of containerConfigContributions) {
    await entry.prepare?.({ agentGroupId: agentGroup.id, sessionId: session.id });
  }
  writeDestinations(session);
  writeSessionRouting(agentGroup.id, session.id);

  const containerConfig = buildSpawnConfig(agentGroup);

  const { provider, contribution, runtimeRoute } = resolveProviderContribution(session, agentGroup, containerConfig);
  containerConfig.provider = provider;
  let creationToken: ContainerCreationToken;
  applyContainerMcpServers(containerConfig, session, provider);

  const mounts = buildMounts(agentGroup, session, containerConfig, contribution);
  const ownership = requireContainerOwnership();
  stopContainersUsingSessionPath(sessionDir(agentGroup.id, session.id), ownership.installId);
  countLeftoverAcksBeforeSpawn(session);
  const containerName = createOwnedContainerName(ownership.installId);
  const runtimeIdentity: RuntimeIdentity = {
    incarnationId: generateIncarnationId(),
    startedAt: new Date().toISOString(),
  };
  const containerBearer = newId('bg-bearer');
  const creationReceiptPath = containerCreationReceiptPath(ownership.ledgerPath, containerName);

  const secretEnv: Record<string, string> = {};
  const args = await (testBuildContainerArgsForSpawn ?? buildContainerArgs)(
    mounts,
    containerName,
    agentGroup,
    containerConfig,
    routeAuth(runtimeRoute.route),
    withPreviewEnv(contribution, session),
    runtimeIdentity,
    containerBearer,
    session.id,
    creationReceiptPath,
    secretEnv,
  );

  writeSessionContainerConfig(sessionDir(agentGroup.id, session.id), containerConfig);

  assertContainerSpawnAdmitted(admission);
  try {
    fs.rmSync(path.join(sessionDir(agentGroup.id, session.id), HOST_STOP_REQUEST_FILE), { force: true });
  } catch (err) {
    log.warn('Could not remove stale host-stop marker before container spawn', { sessionId: session.id, err });
  }

  const route = {
    runtime: channelRuntime(runtimeRoute.route.channel),
    model: runtimeRoute.route.model,
    authMode: routeAuth(runtimeRoute.route).mode,
  };
  registerContainerBearer(containerBearer, { agentGroupId: agentGroup.id, sessionId: session.id, runtimeRoute: route });

  try {
    creationToken = recordContainerBeforeSpawn(ownership.installId, ownership.ledgerPath, containerName);
  } catch (err) {
    unregisterContainerBearer(containerBearer);
    throw err;
  }

  log.info('Spawning container', {
    sessionId: session.id,
    agentGroup: agentGroup.name,
    containerName,
    incarnationId: runtimeIdentity.incarnationId,
    argsHead: args.slice(0, 8),
    argsTail: args.slice(-6),
  });

  const spawnedAt = Date.now();
  let container: ChildProcess;
  try {
    container = spawn(CONTAINER_RUNTIME_BIN, args, {
      env: { ...process.env, ...secretEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    unregisterContainerBearer(containerBearer);
    try {
      recordContainerSpawnNotStarted(ownership.installId, ownership.ledgerPath, creationToken);
      const result = reconcileContainerCreation(ownership.installId, ownership.ledgerPath, creationToken);
      if (result.errors.length > 0) {
        log.error('Synchronous spawn failure left a durable creation record for later cleanup', {
          containerName,
          errors: result.errors,
        });
      }
    } catch (ledgerErr) {
      throw new AggregateError([err, ledgerErr], `Container spawn and its durable result recording both failed`, {
        cause: ledgerErr,
      });
    }
    throw err;
  }

  const active: ActiveContainer = {
    process: container,
    containerName,
    creationToken,
    agentGroupId: agentGroup.id,
    spawnConfirmed: false,
    spawnFailed: false,
    wrapperClosed: false,
    runtimeObserved: false,
    ...runtimeIdentity,
  };
  container.once('spawn', () => {
    active.spawnConfirmed = true;
    observeCreatedRuntimeObject(active, ownership);
  });
  activeContainers.set(session.id, active);
  markContainerRunning(session.id);

  recordRuntimeEvent({
    severity: 'info',
    summary: `Container spawned (${agentGroup.name})`,
    agentGroupId: agentGroup.id,
    sessionId: session.id,
    detail: {
      kind: 'container.spawned',
      incarnationId: runtimeIdentity.incarnationId,
      image: containerConfig.imageTag || CONTAINER_IMAGE,
      argsHead: args.slice(0, 8).join(' '),
      mountCount: mounts.length,
    },
  });

  container.stderr?.on('data', (data) => {
    for (const line of data.toString().trim().split('\n')) {
      if (line) log.info(line, { container: agentGroup.folder });
    }
  });

  container.stdout?.on('data', () => {});

  container.on('close', (code, signal) => {
    active.wrapperClosed = true;
    if (activeContainers.get(session.id) === active) activeContainers.delete(session.id);
    if (active.spawnFailed) return;
    try {
      recordContainerWrapperFinished(ownership.installId, ownership.ledgerPath, creationToken, { code, signal });
      reconcileRecordedCreation(active, ownership);
    } catch (err) {
      log.error('Could not persist the container wrapper result; reservation retained', { containerName, err });
    }
    unregisterContainerBearer(containerBearer);
    markContainerStopped(session.id);
    stopTypingRefresh(session.id);
    const durationMs = Date.now() - spawnedAt;
    const exitCode = code ?? -1;
    const killedReason = consumeIntentionalKill(containerName);
    const oomSuspected = signal == null && (exitCode === 137 || exitCode === 134);
    const severity: 'info' | 'error' | 'critical' = killedReason
      ? 'info'
      : exitCode === 0
        ? 'info'
        : oomSuspected
          ? 'critical'
          : 'error';
    const exitLogFn = severity === 'info' ? log.info : log.error;
    exitLogFn('Container exited', {
      sessionId: session.id,
      agentGroupId: agentGroup.id,
      code: exitCode,
      signal: signal ?? undefined,
      durationMs,
      containerName,
    });
    const exitSummary = killedReason
      ? `Container stopped (${killedReason})`
      : severity === 'critical'
        ? `Container exited (code=${exitCode}, suspected OOM)`
        : `Container exited (code=${exitCode})`;
    recordRuntimeEvent({
      severity,
      summary: exitSummary,
      agentGroupId: agentGroup.id,
      sessionId: session.id,
      detail: {
        kind: 'container.exited',
        code: exitCode,
        signal: signal ?? undefined,
        durationMs,
        incarnationId: runtimeIdentity.incarnationId,
        reason: killedReason,
        oomSuspected: !killedReason && severity === 'critical',
      },
    });
  });

  container.on('error', (err) => {
    if (active.spawnConfirmed) {
      log.error('Container process error after spawn; awaiting close', { sessionId: session.id, err });
      return;
    }

    active.spawnFailed = true;
    if (activeContainers.get(session.id) === active) activeContainers.delete(session.id);
    consumeIntentionalKill(containerName);
    try {
      recordContainerSpawnNotStarted(ownership.installId, ownership.ledgerPath, creationToken);
      reconcileRecordedCreation(active, ownership);
    } catch (ledgerErr) {
      log.error('Could not persist the failed-spawn result; reservation retained', { containerName, err: ledgerErr });
    }
    unregisterContainerBearer(containerBearer);
    markContainerStopped(session.id);
    stopTypingRefresh(session.id);
    log.error('Container spawn error', { sessionId: session.id, err });
  });
}

export function scrubLegacyContainerCredentials(): {
  claude: ReturnType<typeof scrubAllClaudeOauthCredentials>;
  codex: ReturnType<typeof removeLegacySessionCodexLogins>;
} {
  const sessionsDir = path.join(DATA_DIR, 'v2-sessions');
  return {
    claude: scrubAllClaudeOauthCredentials(sessionsDir),
    codex: removeLegacySessionCodexLogins(sessionsDir),
  };
}

export function killContainer(sessionId: string, reason: string, onExit?: () => void): void {
  const entry = activeContainers.get(sessionId);
  if (!entry) return;

  stampIntentionalContainerStop(entry, reason);

  if (onExit) {
    entry.process.once('close', onExit);
  }

  log.info('Killing container', { sessionId, reason, containerName: entry.containerName });
  try {
    stopContainer(entry.containerName);
  } catch {
    entry.process.kill('SIGKILL');
    forceKillBackingRuntime(entry.containerName);
  }
}

function stampIntentionalContainerStop(entry: ActiveContainer, reason: string): void {
  const stampedAt = Date.now();
  sweepLeakedIntentionalKills(stampedAt);
  intentionalKills.set(entry.containerName, { reason, at: stampedAt });
}

function syncRunningContainerSkillDiscovery(session: Session): void {
  const agentGroup = getAgentGroup(session.agent_group_id);
  if (!agentGroup) {
    log.warn('Cannot sync running container skill discovery: agent group not found', {
      agentGroupId: session.agent_group_id,
      sessionId: session.id,
    });
    return;
  }

  try {
    const containerConfig = buildSpawnConfig(agentGroup);
    const { provider, contribution } = resolveProviderContribution(session, agentGroup, containerConfig);
    containerConfig.provider = provider;
    syncSessionSkillSymlinks(agentGroup, containerConfig, contribution);
  } catch (err) {
    log.warn('Running container skill discovery sync failed', { sessionId: session.id, err });
  }
}

export interface ContainerShutdownOptions {
  activeTurnGraceMs?: number;
  totalTimeoutMs?: number;
  pollIntervalMs?: number;
}

export interface ContainerShutdownResult {
  initialContainerCount: number;
  initialWakeCount: number;
  observedActiveTurnCount: number;
  turnGraceExpired: boolean;
  requestedStopCount: number;
  exitedCount: number;
  remainingSessionIds: string[];
  pendingWakeCount: number;
  elapsedMs: number;
}

const DEFAULT_ACTIVE_TURN_GRACE_MS = 30_000;
const DEFAULT_CONTAINER_SHUTDOWN_TIMEOUT_MS = 45_000;
const DEFAULT_ACTIVE_TURN_POLL_MS = 100;
const DEFAULT_RUNTIME_STOP_ATTEMPT_MS = 5_000;
const DEFAULT_BACKING_RUNTIME_FALLBACK_MS = 3_000;
const DEFAULT_RUNTIME_ABSENCE_PROBE_MS = 1_000;

function positiveFinite(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive finite number`);
  return value;
}

const HOST_STOP_REQUEST_FILE = '.host-stop-after-turn.json';

function inspectActiveTurn(sessionId: string, container: ActiveContainer): ContainerDrainInspection {
  if (testActiveTurnInspector) return testActiveTurnInspector(sessionId, container.incarnationId);
  return inspectSessionContainerDrain(container.agentGroupId, sessionId, container.incarnationId);
}

function requestStopAfterCurrentTurn(sessionId: string, container: ActiveContainer): void {
  const root = sessionDir(container.agentGroupId, sessionId);
  const target = path.join(root, HOST_STOP_REQUEST_FILE);
  const temp = `${target}.${process.pid}.${container.incarnationId}.tmp`;
  fs.writeFileSync(
    temp,
    JSON.stringify({
      schemaVersion: 1,
      sessionId,
      incarnationId: container.incarnationId,
      requestedAt: new Date().toISOString(),
    }),
  );
  fs.renameSync(temp, target);
}

export function requestContainerStopAfterTurn(sessionId: string): boolean {
  const container = activeContainers.get(sessionId);
  if (!container) return false;
  requestStopAfterCurrentTurn(sessionId, container);
  return true;
}

function waitForDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntilDeadline(promise: Promise<unknown>, deadlineMs: number): Promise<boolean> {
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) return false;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), remainingMs);
  });
  const completed = promise.then(() => true as const);
  const result = await Promise.race([completed, timeout]);
  if (timer) clearTimeout(timer);
  return result;
}

function waitForContainerTerminal(entry: ActiveContainer): Promise<void> {
  if (entry.wrapperClosed || entry.spawnFailed) return Promise.resolve();
  return new Promise((resolve) => {
    const terminal = () => {
      entry.process.removeListener('close', terminal);
      entry.process.removeListener('error', failedBeforeSpawn);
      resolve();
    };
    const failedBeforeSpawn = () => {
      if (!entry.spawnConfirmed) terminal();
    };
    entry.process.once('close', terminal);
    entry.process.on('error', failedBeforeSpawn);
    if (entry.wrapperClosed || entry.spawnFailed) terminal();
  });
}

function beginGracefulContainerStop(
  sessionId: string,
  entry: ActiveContainer,
  reason: string,
  phaseDeadlineMs: number,
): Promise<void> {
  stampIntentionalContainerStop(entry, reason);
  const remainingMs = phaseDeadlineMs - Date.now();
  log.info('Killing container', { sessionId, reason, containerName: entry.containerName });
  if (remainingMs <= 0) {
    return Promise.reject(new Error('Graceful container-stop phase has no remaining budget'));
  }
  return stopContainerAsync(entry.containerName, remainingMs);
}

function signalContainerWrapper(entry: ActiveContainer): void {
  if (entry.wrapperClosed || entry.spawnFailed) return;
  try {
    entry.process.kill('SIGKILL');
  } catch {}
}

async function waitForRuntimeContainersAbsent(
  containerNames: ReadonlySet<string>,
  deadlineMs: number,
  pollIntervalMs: number,
  onSample: (remainingNames: ReadonlySet<string>) => void,
): Promise<void> {
  let absentInPreviousSample = new Set<string>();
  while (Date.now() < deadlineMs) {
    const commandBudgetMs = Math.min(DEFAULT_RUNTIME_ABSENCE_PROBE_MS, deadlineMs - Date.now());
    if (commandBudgetMs <= 0) break;
    try {
      const runtimeNames = new Set(
        await listNanoclawRuntimeContainerNames(requireContainerOwnership().installId, commandBudgetMs),
      );
      const absentNow = new Set([...containerNames].filter((name) => !runtimeNames.has(name)));
      const remaining = new Set(
        [...containerNames].filter((name) => !absentNow.has(name) || !absentInPreviousSample.has(name)),
      );
      onSample(remaining);
      if (remaining.size === 0) return;
      absentInPreviousSample = absentNow;
    } catch (err) {
      absentInPreviousSample = new Set();
      onSample(containerNames);
      log.warn('Could not verify container runtime absence during shutdown', { err });
    }
    const sleepMs = Math.min(pollIntervalMs, deadlineMs - Date.now());
    if (sleepMs > 0) await waitForDelay(sleepMs);
  }
}

export async function stopAllActiveContainers(
  reason: string,
  options: ContainerShutdownOptions = {},
): Promise<ContainerShutdownResult> {
  stopAcceptingContainerSpawns();
  const startedAtMs = Date.now();
  const activeTurnGraceMs = positiveFinite(
    options.activeTurnGraceMs ?? DEFAULT_ACTIVE_TURN_GRACE_MS,
    'activeTurnGraceMs',
  );
  const totalTimeoutMs = positiveFinite(
    options.totalTimeoutMs ?? DEFAULT_CONTAINER_SHUTDOWN_TIMEOUT_MS,
    'totalTimeoutMs',
  );
  const pollIntervalMs = positiveFinite(options.pollIntervalMs ?? DEFAULT_ACTIVE_TURN_POLL_MS, 'pollIntervalMs');
  const deadlineMs = startedAtMs + totalTimeoutMs;
  const stopPhaseReserveMs = Math.min(15_000, Math.max(1, Math.floor(totalTimeoutMs / 3)));
  const turnDeadlineMs = Math.min(deadlineMs - stopPhaseReserveMs, startedAtMs + activeTurnGraceMs);
  const initialContainerCount = activeContainers.size;
  const initialWakeCount = wakePromises.size;
  const observedActiveSessions = new Set<string>();

  for (const [sessionId, container] of activeContainers) {
    try {
      requestStopAfterCurrentTurn(sessionId, container);
    } catch (err) {
      log.warn('Failed to request container stop after current turn', { sessionId, err });
    }
  }

  while (Date.now() < turnDeadlineMs) {
    const waitingSessions: string[] = [];
    for (const [sessionId, container] of activeContainers) {
      const state = inspectActiveTurn(sessionId, container);
      if (state.turn !== 'idle' || !state.quiesced) {
        waitingSessions.push(sessionId);
        if (state.turn === 'active') observedActiveSessions.add(sessionId);
      }
    }
    if (waitingSessions.length === 0 && wakePromises.size === 0) break;
    const sleepMs = Math.min(pollIntervalMs, turnDeadlineMs - Date.now());
    if (sleepMs > 0) await waitForDelay(sleepMs);
  }

  const stillWaiting = [...activeContainers].some(([sessionId, container]) => {
    const state = inspectActiveTurn(sessionId, container);
    if (state.turn === 'active') observedActiveSessions.add(sessionId);
    return state.turn !== 'idle' || !state.quiesced;
  });
  const turnGraceExpired = stillWaiting || wakePromises.size > 0;

  const snapshot = [...activeContainers.entries()];
  const terminalPromises = snapshot.map(([, entry]) => waitForContainerTerminal(entry));

  const beforeGracefulMs = Math.max(0, deadlineMs - Date.now());
  const gracefulBudgetMs = Math.min(DEFAULT_RUNTIME_STOP_ATTEMPT_MS, Math.max(1, Math.floor(beforeGracefulMs / 3)));
  const gracefulDeadlineMs = Math.min(deadlineMs, Date.now() + gracefulBudgetMs);
  const gracefulStops = snapshot.map(([sessionId, entry]) =>
    beginGracefulContainerStop(sessionId, entry, reason, gracefulDeadlineMs).catch((err) => {
      log.warn('Graceful container stop failed; escalating inside shared deadline', {
        sessionId,
        containerName: entry.containerName,
        err,
      });
    }),
  );
  await waitUntilDeadline(Promise.allSettled(gracefulStops), gracefulDeadlineMs);

  for (const [, entry] of snapshot) signalContainerWrapper(entry);
  const beforeFallbackMs = Math.max(0, deadlineMs - Date.now());
  const fallbackBudgetMs = Math.min(DEFAULT_BACKING_RUNTIME_FALLBACK_MS, Math.max(1, Math.floor(beforeFallbackMs / 2)));
  const fallbackDeadlineMs = Math.min(deadlineMs, Date.now() + fallbackBudgetMs);
  const backingFallbacks = snapshot.map(([, entry]) =>
    fallbackDeadlineMs > Date.now()
      ? forceKillBackingRuntimeAsync(entry.containerName, Math.max(1, fallbackDeadlineMs - Date.now()))
      : Promise.resolve(false),
  );
  await waitUntilDeadline(Promise.allSettled(backingFallbacks), fallbackDeadlineMs);

  const trackedRuntimeNames = new Set(snapshot.map(([, entry]) => entry.containerName));
  let runtimeRemainingNames = new Set(trackedRuntimeNames);
  const wrappersSettled = await waitUntilDeadline(Promise.allSettled(terminalPromises), deadlineMs);
  if (wrappersSettled && Date.now() < deadlineMs) {
    await waitUntilDeadline(
      waitForRuntimeContainersAbsent(trackedRuntimeNames, deadlineMs, pollIntervalMs, (remaining) => {
        runtimeRemainingNames = new Set(remaining);
      }),
      deadlineMs,
    );
  }

  const remainingSessionIds = snapshot
    .filter(
      ([, entry]) => !(entry.wrapperClosed || entry.spawnFailed) || runtimeRemainingNames.has(entry.containerName),
    )
    .map(([sessionId]) => sessionId);
  return {
    initialContainerCount,
    initialWakeCount,
    observedActiveTurnCount: observedActiveSessions.size,
    turnGraceExpired,
    requestedStopCount: snapshot.length,
    exitedCount: snapshot.length - remainingSessionIds.length,
    remainingSessionIds,
    pendingWakeCount: wakePromises.size,
    elapsedMs: Date.now() - startedAtMs,
  };
}

function resolveProviderContribution(
  session: Session,
  agentGroup: AgentGroup,
  containerConfig: import('./container-config.js').ContainerConfig,
): {
  provider: string;
  contribution: ProviderContainerContribution;
  runtimeRoute: ResolvedRuntimeRoute;
} {
  const runtimeRoute = resolveRuntimeRoute(containerConfig.runtimeRoutes, session.runtime_route_id);
  applyRuntimeRouteToConfig(containerConfig, runtimeRoute);
  const provider = channelRuntime(runtimeRoute.route.channel);
  checkRouteCanStart(runtimeRoute);
  const fn = getProviderContainerConfig(provider);
  const contribution = fn
    ? fn({
        sessionDir: sessionDir(agentGroup.id, session.id),
        stateDir: DATA_DIR,
        agentGroupId: agentGroup.id,
        containerConfig,
        route: { model: runtimeRoute.route.model, auth: routeAuth(runtimeRoute.route) },
        hostEnv: process.env,
      })
    : {};
  return { provider, contribution, runtimeRoute };
}

export function buildMounts(
  agentGroup: AgentGroup,
  session: Session,
  containerConfig: import('./container-config.js').ContainerConfig,
  providerContribution: ProviderContainerContribution,
): VolumeMount[] {
  const projectRoot = process.cwd();
  const groupDir = resolveGroupFolderPath(agentGroup.folder);
  const claudeDir = path.join(DATA_DIR, 'v2-sessions', agentGroup.id, '.claude-shared');

  syncSessionSkillSymlinks(agentGroup, containerConfig, providerContribution);

  reportInstructionToolGaps(agentGroup.id, composeGroupClaudeMd(agentGroup));

  const mounts: VolumeMount[] = [];
  const sessDir = sessionDir(agentGroup.id, session.id);

  initSessionFolder(agentGroup.id, session.id);

  mounts.push(
    ...planWorkspaceMounts({
      sessionDir: sessDir,
      groupDir,
      fragmentsDir: fs.existsSync(path.join(groupDir, '.claude-fragments'))
        ? path.join(groupDir, '.claude-fragments')
        : null,
      instructionsDir: fs.existsSync(path.join(groupDir, AGENT_INSTRUCTIONS_DIR))
        ? path.join(groupDir, AGENT_INSTRUCTIONS_DIR)
        : null,
    }).map((planned) => ({
      hostPath: planned.hostPath,
      containerPath: planned.containerPath,
      readonly: planned.readonly,
    })),
  );

  const sharedDataAllowed = containerSharedDataAllowed(containerConfigContributions, agentGroup.id);
  const globalDir = path.join(GROUPS_DIR, 'global');
  mounts.push(
    ...planGlobalReadonlyMounts(sharedDataAllowed && fs.existsSync(globalDir) ? globalDir : null).map((planned) => ({
      hostPath: planned.hostPath,
      containerPath: planned.containerPath,
      readonly: planned.readonly,
    })),
  );

  const providerFamily = protocolFamilyForProvider(containerConfig.provider);
  if (providerFamily === 'anthropic') {
    mounts.push(
      ...planProviderCredentialMounts({ providerFamily, claudeDir }).map((planned) => ({
        hostPath: planned.hostPath,
        containerPath: planned.containerPath,
        readonly: planned.readonly,
      })),
    );

    scrubClaudeOauthCredential(claudeDir);
  }

  const agentRunnerSrc = path.join(projectRoot, 'container', 'agent-runner', 'src');
  const sharedContractsSrc = path.join(projectRoot, 'src', 'shared', 'contracts', 'shared');
  const skillsSrc = path.join(projectRoot, 'container', 'skills');
  mounts.push(
    ...planProductCodeMounts({
      agentRunnerSrc,
      sharedContractsSrc,
      skillsSrc: fs.existsSync(skillsSrc) ? skillsSrc : null,
      hostPluginDir: providerFamily === 'anthropic' ? hostPluginDirectory(agentGroup.id) : null,
    }).map((planned) => ({
      hostPath: planned.hostPath,
      containerPath: planned.containerPath,
      readonly: planned.readonly,
    })),
  );

  if (sharedDataAllowed && containerConfig.additionalMounts && containerConfig.additionalMounts.length > 0) {
    const validated = validateAdditionalMounts(containerConfig.additionalMounts, agentGroup.name);
    mounts.push(...validated);
  }

  if (providerContribution.mounts) {
    mounts.push(...providerContribution.mounts);
  }

  for (const contribution of containerConfigContributions) {
    if (!contribution.mounts) continue;
    mounts.push(
      ...contribution.mounts({ agentGroupId: agentGroup.id, sessionDir: sessDir, sharedDataAllowed, mounts }),
    );
  }

  reportMountPlanViolations(agentGroup, session, mounts);

  return mounts;
}

function reportMountPlanViolations(agentGroup: AgentGroup, session: Session, mounts: readonly VolumeMount[]): void {
  try {
    const planned: PlannedMount[] = mounts.map((mount) => ({
      category: categoriseMount(mount.containerPath),
      hostPath: mount.hostPath,
      containerPath: mount.containerPath,
      readonly: mount.readonly === true,
    }));
    const violations = validateMountPlan(planned);
    if (violations.length === 0) return;
    log.warn('Mount plan violates a declared invariant', {
      sessionId: session.id,
      agentGroupId: agentGroup.id,
      violations: violations.map((v) => `${v.kind}: ${v.message}`),
    });
  } catch (err) {
    log.warn('Mount plan check failed', { sessionId: session.id, agentGroupId: agentGroup.id, err });
  }
}

function categoriseMount(containerPath: string): PlannedMount['category'] {
  if (containerPath === '/workspace') return 'session-workspace';
  if (containerPath.startsWith('/workspace/agent')) return 'group-workspace';
  if (containerPath === '/workspace/global') return 'global-readonly';
  if (containerPath.startsWith('/app/')) return 'product-code';
  if (containerPath.startsWith('/home/node/.claude') || containerPath.startsWith('/home/node/.codex')) {
    return 'provider-credentials';
  }
  if (containerPath.startsWith('/home/node/')) return 'tool-cache';
  return 'additional-approved';
}

export async function buildContainerArgs(
  mounts: VolumeMount[],
  containerName: string,
  agentGroup: AgentGroup,
  containerConfig: import('./container-config.js').ContainerConfig,
  auth: RuntimeAuth,
  providerContribution: ProviderContainerContribution,
  runtimeIdentity?: RuntimeIdentity,
  containerBearer?: string,
  sessionId?: string,
  creationReceiptPath?: string,
  secretEnv: Record<string, string> = {},
): Promise<string[]> {
  const args: string[] = [
    'run',
    '--rm',
    '--name',
    containerName,
    '--label',
    containerInstallLabel(requireContainerOwnership().installId),
  ];
  if (creationReceiptPath) args.push('--cidfile', creationReceiptPath);

  // Secrets never go on the runtime command line: any local user can read a
  // process's argv (`ps`), and the Apple Container / Docker CLI keeps running
  // for the container's whole life. `-e NAME` makes both runtimes copy the
  // value from the CLI's own environment, which the caller builds from
  // `secretEnv` and only the process owner can read.
  const pushSecretEnv = (name: string, value: string) => {
    secretEnv[name] = value;
    args.push('-e', name);
  };

  args.push('--workdir', '/workspace/agent');

  args.push('-e', `TZ=${TIMEZONE}`);

  if (runtimeIdentity) {
    args.push('-e', `NANOCLAW_CONTAINER_INCARNATION_ID=${runtimeIdentity.incarnationId}`);
    args.push('-e', `NANOCLAW_CONTAINER_STARTED_AT=${runtimeIdentity.startedAt}`);
  }

  args.push('-e', `NANOCLAW_AGENT_GROUP_ID=${agentGroup.id}`);
  if (sessionId) {
    args.push('-e', `NANOCLAW_SESSION_ID=${sessionId}`);
  }

  const sharedDataAllowed = containerSharedDataAllowed(containerConfigContributions, agentGroup.id);
  const groupServices = containerServices.filter(
    (service) =>
      containerServiceServesGroup(service, agentGroup.id) &&
      (sharedDataAllowed || containerServiceGroupIds(service)?.includes(agentGroup.id)),
  );
  for (const service of groupServices) {
    if (service.agentGroupIdEnv) args.push('-e', `${service.agentGroupIdEnv}=${agentGroup.id}`);
  }

  if (providerContribution.env) {
    for (const [key, value] of Object.entries(providerContribution.env)) {
      args.push('-e', `${key}=${value}`);
    }
  }

  const proxyHost = getCredentialProxyContainerHost();
  const apiKeyValue = containerBearer ?? 'placeholder';
  const providerFamily = protocolFamilyForProvider(containerConfig.provider);
  if (auth.mode === 'api-key') {
    if (providerFamily === 'openai') {
      args.push('-e', `OPENAI_BASE_URL=http://${proxyHost}:${CREDENTIAL_PROXY_PORT}/${auth.outlet}/v1`);
      pushSecretEnv('OPENAI_API_KEY', apiKeyValue);
    } else {
      args.push('-e', `ANTHROPIC_BASE_URL=http://${proxyHost}:${CREDENTIAL_PROXY_PORT}/${auth.outlet}`);
      pushSecretEnv('ANTHROPIC_API_KEY', apiKeyValue);
    }
  } else if (providerFamily === 'anthropic') {
    args.push('-e', `ANTHROPIC_BASE_URL=http://${proxyHost}:${CREDENTIAL_PROXY_PORT}/claude-oauth`);
    pushSecretEnv('CLAUDE_CODE_OAUTH_TOKEN', apiKeyValue);
  } else {
    args.push('-e', `OPENAI_BASE_URL=http://${proxyHost}:${CREDENTIAL_PROXY_PORT}/${CODEX_OAUTH_OUTLET}`);
    pushSecretEnv('OPENAI_API_KEY', apiKeyValue);
  }

  const hostServiceBase = `http://${proxyHost}:${CREDENTIAL_PROXY_PORT}`;
  for (const service of groupServices) {
    args.push('-e', `${service.urlEnv}=${hostServiceBase}${service.pathPrefix}`);
  }
  if (containerBearer) {
    for (const service of groupServices) {
      if (service.bearerEnv) pushSecretEnv(service.bearerEnv, containerBearer);
    }
    pushSecretEnv('NANOCLAW_REALTIME_BEARER', containerBearer);
  }
  const forwardedEnv = groupServices.flatMap((service) => containerServiceForwardedEnv(service));

  const envContext = {
    agentGroupId: agentGroup.id,
    config: containerConfig,
    sharedDataAllowed,
    hostAddress: proxyHost,
  };
  const envNames = new Set(args.flatMap((arg, i) => (args[i - 1] === '-e' ? [arg.split('=')[0]] : [])));
  for (const contribution of containerConfigContributions) {
    for (const entry of contribution.env?.(envContext) ?? []) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(entry.name) || envNames.has(entry.name)) {
        throw new Error(`Container config ${contribution.name} cannot set variable ${entry.name}`);
      }
      envNames.add(entry.name);
      if (entry.secret) pushSecretEnv(entry.name, entry.value);
      else args.push('-e', `${entry.name}=${entry.value}`);
      if (entry.forward) forwardedEnv.push(entry.name);
    }
  }
  if (forwardedEnv.length > 0) {
    args.push('-e', `NANOCLAW_HOST_BRIDGE_FORWARD_KEYS=${forwardedEnv.join(',')}`);
  }
  if (UNAVAILABLE_CAPABILITIES.size > 0) {
    args.push('-e', `NANOCLAW_UNAVAILABLE_CAPABILITIES=${[...UNAVAILABLE_CAPABILITIES].join(',')}`);
  }

  if (containerConfig.provider === 'codex') {
    const codexEffort = containerConfig.codexReasoningEffort ?? containerConfig.effort ?? 'xhigh';
    args.push('-e', `NANOCLAW_CODEX_REASONING_EFFORT=${codexEffort}`);
    args.push('-e', `NANOCLAW_CODEX_SERVICE_TIER=${containerConfig.codexServiceTier ?? 'default'}`);
  }

  args.push(...hostGatewayArgs());

  for (const entry of aiEgressContainerEnv(proxyHost, AI_EGRESS_PROXY)) args.push('-e', entry);
  if (CONTAINER_RUNTIME_BIN === 'docker') args.push(...aiEgressHostPinArgs(AI_EGRESS_PROXY));

  args.push(...hostUserArgs());

  for (const mount of mounts) {
    if (mount.readonly) {
      args.push(...readonlyMountArgs(mount.hostPath, mount.containerPath));
    } else {
      args.push(...writableMountArgs(mount.hostPath, mount.containerPath));
    }
  }

  args.push('--entrypoint', 'bash');

  const imageTag = containerConfig.imageTag || CONTAINER_IMAGE;
  args.push(imageTag);

  args.push('-c', 'exec bun run /app/src/index.ts');

  return args;
}

export async function buildAgentGroupImage(agentGroupId: string): Promise<void> {
  const agentGroup = getAgentGroup(agentGroupId);
  if (!agentGroup) throw new Error('Agent group not found');

  const config = getGroupConfig(agentGroup.id);
  if (!config) throw new Error('Group configuration not found');
  const aptPackages = config.packages.apt;
  const npmPackages = config.packages.npm;

  if (aptPackages.length === 0 && npmPackages.length === 0) {
    throw new Error('No packages to install. Use install_packages first.');
  }

  let dockerfile = `FROM ${CONTAINER_IMAGE}\nUSER root\n`;
  if (aptPackages.length > 0) {
    dockerfile += `RUN apt-get update && apt-get install -y ${aptPackages.join(' ')} && rm -rf /var/lib/apt/lists/*\n`;
  }
  if (npmPackages.length > 0) {
    // pnpm skips build scripts of packages not allowlisted in /root/.npmrc,
    // which would leave packages with postinstall silently broken.
    const allowlist = npmPackages.map((p) => `echo 'only-built-dependencies[]=${p}' >> /root/.npmrc`).join(' && ');
    dockerfile += `RUN ${allowlist} && pnpm install -g ${npmPackages.join(' ')}\n`;
  }
  dockerfile += 'USER node\n';

  const imageTag = getAgentGroupImageTag(agentGroup.id) || `nanoclaw-agent:${agentGroupId}`;

  log.info('Building per-agent-group image', { agentGroupId, imageTag, apt: aptPackages, npm: npmPackages });

  const tmpDockerfile = path.join(DATA_DIR, `Dockerfile.${agentGroupId}`);
  fs.writeFileSync(tmpDockerfile, dockerfile);
  try {
    await execFileAsync(CONTAINER_RUNTIME_BIN, ['build', '-t', imageTag, '-f', tmpDockerfile, '.'], {
      cwd: DATA_DIR,
      shell: false,
      maxBuffer: IMAGE_BUILD_MAX_BUFFER,
      timeout: 900_000,
    });
  } finally {
    fs.unlinkSync(tmpDockerfile);
  }

  setAgentGroupImageTag(agentGroup.id, imageTag);

  log.info('Per-agent-group image built', { agentGroupId, imageTag });
}
