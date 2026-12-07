import { DATA_DIR } from '../shared/config.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CONFIRM_ABSENT_FLAG,
  clearCreationConfirmedAbsent,
  cleanupOwnedContainers,
  containerCleanupSucceeded,
  inspectContainerOwnership,
} from '../core/container/container-ownership.js';
import { CONTAINER_RUNTIME_BIN } from '../core/container/container-runtime.js';
import { acquireHostLock, readHostLock, releaseHostLock } from '../shared/host-runtime/host-lock.js';
import { requestHostShutdown } from '../shared/host-runtime/host-control.js';
import { isCanonicalInstallId, readRequiredInstallId } from '../shared/installation/install-id.js';
import {
  createHostProcessIdentity,
  matchProcessIdentity,
  observeProcessStart,
  sameHostProcessIdentity,
  type HostProcessIdentity,
} from '../shared/host-runtime/process-identity.js';
import { readHostReady, removeHostReadyIfOwned } from '../shared/host-runtime/ready-file.js';
import {
  beginHostStartCancellation,
  clearHostStartCancellation,
  hostStartCancellationPath,
  isHostStartCancelled,
  readHostStartCancellation,
} from '../shared/host-runtime/start-cancellation.js';

const EXIT_USAGE = 2;
const EXIT_INSTALL_ID = 3;
const EXIT_IDENTITY = 4;
const EXIT_TIMEOUT = 5;
const EXIT_CONTAINERS = 6;
const EXIT_NO_HOST = 10;
const EXIT_STARTING = 11;
const EXIT_RECOVERY_REQUIRED = 12;
const LIFECYCLE_OPERATION_LOCK_ID = '00000000-0000-0000-0000-000000000002';

interface ControlPaths {
  projectRoot: string;
  installIdFile: string;
  lockDir: string;
  readyFile: string;
  controlSocket: string;
  ledgerFile: string;
  lifecycleOperationLockDir: string;
}

interface CommandResult {
  exitCode: number;
  body: Record<string, unknown>;
}

function pathsFor(projectRoot: string): ControlPaths {
  const root = path.resolve(projectRoot);
  const data = DATA_DIR;
  return {
    projectRoot: root,
    installIdFile: path.join(data, 'install-id'),
    lockDir: path.join(data, 'host-runtime.lock'),
    readyFile: path.join(data, 'host-ready.json'),
    controlSocket: path.join(data, 'host-runtime.lock', 'control.sock'),
    ledgerFile: path.join(data, 'started-containers.json'),
    lifecycleOperationLockDir: path.join(data, 'host-lifecycle-operation.lock'),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function positiveNumber(value: string | undefined, name: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${name} must be a non-negative finite number`);
  return parsed;
}

function positiveInteger(value: string | undefined, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

function sameReadyOwner(identity: HostProcessIdentity, ready: HostProcessIdentity): boolean {
  return sameHostProcessIdentity(identity, ready);
}

interface WaitForHostReadyDependencies {
  matchProcessIdentity?: typeof matchProcessIdentity;
  observeProcessStart?: typeof observeProcessStart;
}

function processUnknown(
  command: 'status' | 'wait-ready',
  error: string,
  details: Record<string, unknown> = {},
): CommandResult {
  return {
    exitCode: EXIT_IDENTITY,
    body: { ok: false, command, state: 'unknown', ...details, error },
  };
}

function conflictingLiveReady(
  command: 'status' | 'wait-ready',
  owner: HostProcessIdentity | null,
  ready: HostProcessIdentity | null,
  matchProcess: typeof matchProcessIdentity,
): CommandResult | null {
  if (!ready || (owner && sameReadyOwner(owner, ready))) return null;
  const match = matchProcess(ready);
  if (match.status === 'unknown') return processUnknown(command, match.error, { ready });
  if (match.status !== 'running') return null;
  return {
    exitCode: EXIT_IDENTITY,
    body: {
      ok: false,
      command,
      state: owner ? 'conflicting-live-ready' : 'live-ready-without-lock',
      ...(owner ? { owner } : {}),
      ready,
    },
  };
}

function confirmReadySnapshot(
  command: 'status' | 'wait-ready',
  paths: ControlPaths,
  installId: string,
  owner: HostProcessIdentity,
  ready: HostProcessIdentity,
  matchProcess: typeof matchProcessIdentity,
): CommandResult {
  const installIdBefore = readRequiredInstallId(paths.installIdFile);
  const cancelledBefore = isHostStartCancelled(path.dirname(paths.installIdFile));
  const confirmedOwner = readHostLock(paths.lockDir);
  const confirmedReady = readHostReady(paths.readyFile);
  const cancelledAfter = isHostStartCancelled(path.dirname(paths.installIdFile));
  const installIdAfter = readRequiredInstallId(paths.installIdFile);
  if (installIdBefore !== installId || installIdAfter !== installId) {
    return { exitCode: EXIT_INSTALL_ID, body: { ok: false, command, state: 'install-id-changed' } };
  }
  if (cancelledBefore || cancelledAfter) {
    return { exitCode: EXIT_RECOVERY_REQUIRED, body: { ok: false, command, state: 'recovery-required' } };
  }
  if (
    !confirmedOwner ||
    !confirmedReady ||
    !sameHostProcessIdentity(owner, confirmedOwner) ||
    !sameHostProcessIdentity(ready, confirmedReady)
  ) {
    return {
      exitCode: EXIT_IDENTITY,
      body: { ok: false, command, state: 'lifecycle-state-changed', owner, ready },
    };
  }
  const match = matchProcess(confirmedOwner);
  if (match.status === 'unknown') return processUnknown(command, match.error, { owner: confirmedOwner });
  if (match.status !== 'running') {
    return { exitCode: EXIT_NO_HOST, body: { ok: false, command, state: 'host-exited', owner: confirmedOwner } };
  }
  return { exitCode: 0, body: { ok: true, command, state: 'ready', owner: confirmedOwner, ready: confirmedReady } };
}

export function inspectHostStatus(projectRoot: string): CommandResult {
  const paths = pathsFor(projectRoot);
  const installId = readRequiredInstallId(paths.installIdFile);
  if (isHostStartCancelled(path.dirname(paths.installIdFile))) {
    return {
      exitCode: EXIT_RECOVERY_REQUIRED,
      body: { ok: false, command: 'status', state: 'recovery-required', installId },
    };
  }
  const owner = readHostLock(paths.lockDir);
  const ready = readHostReady(paths.readyFile);
  if (!owner) {
    const conflict = conflictingLiveReady('status', null, ready, matchProcessIdentity);
    if (conflict) return conflict;
    return { exitCode: EXIT_NO_HOST, body: { ok: true, command: 'status', state: 'stopped', installId } };
  }
  if (owner.installId !== installId) {
    return {
      exitCode: EXIT_IDENTITY,
      body: { ok: false, command: 'status', state: 'identity-conflict', installId, owner },
    };
  }
  const match = matchProcessIdentity(owner);
  if (match.status === 'unknown') {
    return { exitCode: EXIT_IDENTITY, body: { ok: false, command: 'status', state: 'unknown', error: match.error } };
  }
  if (match.status !== 'running') {
    const conflict = conflictingLiveReady('status', owner, ready, matchProcessIdentity);
    if (conflict) return conflict;
    return { exitCode: EXIT_NO_HOST, body: { ok: true, command: 'status', state: 'stopped', staleOwner: owner } };
  }
  const conflict = conflictingLiveReady('status', owner, ready, matchProcessIdentity);
  if (conflict) return conflict;
  if (ready && sameReadyOwner(owner, ready)) {
    return confirmReadySnapshot('status', paths, installId, owner, ready, matchProcessIdentity);
  }
  return { exitCode: EXIT_STARTING, body: { ok: true, command: 'status', state: 'starting', owner } };
}

export async function waitForHostReady(
  projectRoot: string,
  options: { timeoutSeconds: number; expectedPid?: number; expectedInstallId?: string },
  dependencies: WaitForHostReadyDependencies = {},
): Promise<CommandResult> {
  const paths = pathsFor(projectRoot);
  const hasExpectedPid = options.expectedPid !== undefined;
  const hasExpectedInstallId = options.expectedInstallId !== undefined;
  if (hasExpectedPid !== hasExpectedInstallId) {
    throw new Error('--expected-pid and --expected-install-id must be provided together');
  }
  if (options.expectedInstallId !== undefined && !isCanonicalInstallId(options.expectedInstallId)) {
    throw new Error('--expected-install-id must be a canonical lowercase UUID');
  }
  const installId = options.expectedInstallId ?? readRequiredInstallId(paths.installIdFile);
  const observeExpectedProcess = dependencies.observeProcessStart ?? observeProcessStart;
  const matchProcess = dependencies.matchProcessIdentity ?? matchProcessIdentity;
  let expectedPidStartedAt: string | undefined;
  let expectedPidInitiallyMissing = false;
  if (options.expectedPid !== undefined) {
    const expectedProcess = observeExpectedProcess(options.expectedPid);
    if (expectedProcess.status === 'unknown') {
      return processUnknown('wait-ready', expectedProcess.error, { expectedPid: options.expectedPid });
    }
    if (expectedProcess.status === 'missing') expectedPidInitiallyMissing = true;
    else expectedPidStartedAt = expectedProcess.pidStartedAt;
  }
  const deadline = Date.now() + options.timeoutSeconds * 1000;
  let lastState: string;
  let boundOwner: HostProcessIdentity | undefined;

  for (;;) {
    if (readRequiredInstallId(paths.installIdFile) !== installId) {
      return { exitCode: EXIT_INSTALL_ID, body: { ok: false, command: 'wait-ready', state: 'install-id-changed' } };
    }
    if (isHostStartCancelled(path.dirname(paths.installIdFile))) {
      return {
        exitCode: EXIT_RECOVERY_REQUIRED,
        body: { ok: false, command: 'wait-ready', state: 'recovery-required' },
      };
    }
    let owner = readHostLock(paths.lockDir);
    const ready = readHostReady(paths.readyFile);
    if (owner && owner.installId === installId && boundOwner === undefined && options.expectedPid !== undefined) {
      const isExpectedProcess =
        owner.pid === options.expectedPid &&
        (expectedPidStartedAt === undefined || owner.pidStartedAt === expectedPidStartedAt);
      if (!isExpectedProcess) {
        const staleMatch = matchProcess(owner);
        if (staleMatch.status === 'unknown') return processUnknown('wait-ready', staleMatch.error, { owner });
        if (staleMatch.status !== 'running') owner = null;
      }
    }
    if (owner) {
      if (owner.installId !== installId) {
        return { exitCode: EXIT_IDENTITY, body: { ok: false, command: 'wait-ready', state: 'identity-conflict' } };
      }
      if (options.expectedPid !== undefined && owner.pid !== options.expectedPid) {
        return {
          exitCode: EXIT_IDENTITY,
          body: { ok: false, command: 'wait-ready', state: 'unexpected-pid', expectedPid: options.expectedPid, owner },
        };
      }
      if (expectedPidStartedAt !== undefined && owner.pidStartedAt !== expectedPidStartedAt) {
        return {
          exitCode: EXIT_NO_HOST,
          body: {
            ok: false,
            command: 'wait-ready',
            state: 'expected-pid-reused',
            expectedPid: options.expectedPid,
            expectedPidStartedAt,
            actualPidStartedAt: owner.pidStartedAt,
          },
        };
      }
      if (boundOwner && !sameHostProcessIdentity(boundOwner, owner)) {
        return {
          exitCode: EXIT_IDENTITY,
          body: { ok: false, command: 'wait-ready', state: 'owner-changed', expectedOwner: boundOwner, owner },
        };
      }
      const conflict = conflictingLiveReady('wait-ready', owner, ready, matchProcess);
      if (conflict) return conflict;
      if (expectedPidInitiallyMissing) {
        return {
          exitCode: EXIT_NO_HOST,
          body: {
            ok: false,
            command: 'wait-ready',
            state: 'host-exited-before-lock',
            expectedPid: options.expectedPid,
          },
        };
      }
      const match = matchProcess(owner);
      if (match.status === 'unknown') {
        return processUnknown('wait-ready', match.error, { owner });
      }
      if (match.status !== 'running') {
        return { exitCode: EXIT_NO_HOST, body: { ok: false, command: 'wait-ready', state: 'host-exited', owner } };
      }
      boundOwner = owner;
      if (ready && sameReadyOwner(owner, ready)) {
        return confirmReadySnapshot('wait-ready', paths, installId, owner, ready, matchProcess);
      }
      lastState = 'starting';
    } else {
      const conflict = conflictingLiveReady('wait-ready', null, ready, matchProcess);
      if (conflict) return conflict;
      if (boundOwner) {
        const match = matchProcess(boundOwner);
        if (match.status === 'unknown') return processUnknown('wait-ready', match.error, { owner: boundOwner });
        if (match.status === 'running') {
          return {
            exitCode: EXIT_IDENTITY,
            body: { ok: false, command: 'wait-ready', state: 'owner-lock-lost', owner: boundOwner },
          };
        }
        return {
          exitCode: EXIT_NO_HOST,
          body: { ok: false, command: 'wait-ready', state: 'host-exited-after-lock', owner: boundOwner },
        };
      }
      if (options.expectedPid === undefined) {
        return { exitCode: EXIT_NO_HOST, body: { ok: false, command: 'wait-ready', state: 'no-host' } };
      }
      if (expectedPidInitiallyMissing) {
        return {
          exitCode: EXIT_NO_HOST,
          body: {
            ok: false,
            command: 'wait-ready',
            state: 'host-exited-before-lock',
            expectedPid: options.expectedPid,
          },
        };
      }
      {
        const expectedProcess = observeExpectedProcess(options.expectedPid);
        if (expectedProcess.status === 'unknown') {
          return processUnknown('wait-ready', expectedProcess.error, { expectedPid: options.expectedPid });
        }
        if (expectedProcess.status === 'missing') {
          return {
            exitCode: EXIT_NO_HOST,
            body: {
              ok: false,
              command: 'wait-ready',
              state: 'host-exited-before-lock',
              expectedPid: options.expectedPid,
            },
          };
        }
        if (expectedProcess.pidStartedAt !== expectedPidStartedAt) {
          return {
            exitCode: EXIT_NO_HOST,
            body: {
              ok: false,
              command: 'wait-ready',
              state: 'expected-pid-reused',
              expectedPid: options.expectedPid,
              expectedPidStartedAt,
              actualPidStartedAt: expectedProcess.pidStartedAt,
            },
          };
        }
      }
      lastState = 'lock-not-published';
    }
    if (Date.now() >= deadline) break;
    await sleep(Math.min(250, Math.max(1, deadline - Date.now())));
  }

  return {
    exitCode: EXIT_TIMEOUT,
    body: { ok: false, command: 'wait-ready', state: 'timeout', lastState, timeoutSeconds: options.timeoutSeconds },
  };
}

async function waitUntilIdentityGone(identity: HostProcessIdentity, deadline: number): Promise<'gone' | 'timeout'> {
  while (Date.now() < deadline) {
    const match = matchProcessIdentity(identity);
    if (match.status === 'missing' || match.status === 'reused') return 'gone';
    if (match.status === 'unknown') throw new Error(match.error);
    await sleep(Math.min(250, Math.max(1, deadline - Date.now())));
  }
  return 'timeout';
}

async function requestShutdownFromExactOwner(paths: ControlPaths, owner: HostProcessIdentity): Promise<void> {
  const deadline = Date.now() + 5000;
  let lastError: string;
  for (;;) {
    const currentOwner = readHostLock(paths.lockDir);
    if (!currentOwner || !sameHostProcessIdentity(currentOwner, owner)) {
      throw new Error('Host lock owner changed before the shutdown request was accepted');
    }
    const match = matchProcessIdentity(owner);
    if (match.status !== 'running') {
      throw new Error(
        match.status === 'unknown'
          ? `Cannot verify Host process: ${match.error}`
          : 'Host process exited before accepting shutdown',
      );
    }
    try {
      await requestHostShutdown(paths.controlSocket, owner, Math.min(1000, Math.max(1, deadline - Date.now())));
      return;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      if (/identity-mismatch|identity did not match|invalid-request/.test(lastError)) throw error;
    }
    if (Date.now() >= deadline) break;
    await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
  }
  throw new Error(`Host control socket did not become available: ${lastError}`);
}

interface StopHostOptions {
  graceSeconds: number;
  expectedPid?: number;
  expectedInstallId?: string;
}

export async function stopHostProcess(projectRoot: string, options: StopHostOptions): Promise<CommandResult> {
  const paths = pathsFor(projectRoot);
  const hasExpectedPid = options.expectedPid !== undefined;
  const hasExpectedInstallId = options.expectedInstallId !== undefined;
  if (hasExpectedPid && !hasExpectedInstallId) {
    throw new Error('--expected-install-id is required with --expected-pid');
  }
  if (options.expectedInstallId !== undefined && !isCanonicalInstallId(options.expectedInstallId)) {
    throw new Error('--expected-install-id must be a canonical lowercase UUID');
  }
  const installId = options.expectedInstallId ?? readRequiredInstallId(paths.installIdFile);
  const owner = readHostLock(paths.lockDir);
  if (!owner) {
    const ready = readHostReady(paths.readyFile);
    if (ready) {
      const match = matchProcessIdentity(ready);
      if (match.status === 'running') {
        return {
          exitCode: EXIT_IDENTITY,
          body: { ok: false, command: 'stop-host', state: 'live-ready-without-lock', ready },
        };
      }
      if (match.status === 'unknown') {
        return {
          exitCode: EXIT_IDENTITY,
          body: { ok: false, command: 'stop-host', state: 'unknown', error: match.error },
        };
      }
    }
    return { exitCode: 0, body: { ok: true, command: 'stop-host', state: 'already-stopped', signalSent: false } };
  }
  if (owner.installId !== installId) {
    return {
      exitCode: EXIT_IDENTITY,
      body: { ok: false, command: 'stop-host', state: 'identity-conflict', expectedInstallId: installId, owner },
    };
  }
  const initialMatch = matchProcessIdentity(owner);
  if (initialMatch.status === 'unknown') {
    return {
      exitCode: EXIT_IDENTITY,
      body: { ok: false, command: 'stop-host', state: 'unknown', error: initialMatch.error },
    };
  }
  if (initialMatch.status !== 'running') {
    return {
      exitCode: 0,
      body: { ok: true, command: 'stop-host', state: 'already-stopped', signalSent: false, staleOwner: owner },
    };
  }
  if (options.expectedPid !== undefined && owner.pid !== options.expectedPid) {
    return {
      exitCode: EXIT_IDENTITY,
      body: { ok: false, command: 'stop-host', state: 'unexpected-pid', expectedPid: options.expectedPid, owner },
    };
  }

  try {
    await requestShutdownFromExactOwner(paths, owner);
  } catch (error) {
    return {
      exitCode: EXIT_IDENTITY,
      body: {
        ok: false,
        command: 'stop-host',
        state: 'control-request-failed',
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }
  const graceful = await waitUntilIdentityGone(owner, Date.now() + options.graceSeconds * 1000);
  if (graceful === 'gone') {
    return {
      exitCode: 0,
      body: { ok: true, command: 'stop-host', state: 'stopped', requestSent: true },
    };
  }
  return {
    exitCode: EXIT_TIMEOUT,
    body: {
      ok: false,
      command: 'stop-host',
      state: 'shutdown-timeout',
      owner,
      requestSent: true,
    },
  };
}

function removeDeadReadyRecord(paths: ControlPaths, installId: string): void {
  const ready = readHostReady(paths.readyFile);
  if (!ready) return;
  if (ready.installId !== installId) throw new Error('Ready record belongs to a different installation id');
  const match = matchProcessIdentity(ready);
  if (match.status === 'running') throw new Error('Ready record still identifies a live Host');
  if (match.status === 'unknown') throw new Error(`Cannot verify ready owner: ${match.error}`);
  removeHostReadyIfOwned(paths.readyFile, ready);
}

export async function cleanupHostOrphans(
  projectRoot: string,
  expectedInstallId?: string,
  confirmAbsent?: string,
): Promise<CommandResult> {
  const paths = pathsFor(projectRoot);
  if (expectedInstallId !== undefined && !isCanonicalInstallId(expectedInstallId)) {
    throw new Error('--expected-install-id must be a canonical lowercase UUID');
  }
  const installId = expectedInstallId ?? readRequiredInstallId(paths.installIdFile);
  const controller = createHostProcessIdentity(installId);
  const lock = acquireHostLock(paths.lockDir, controller);
  try {
    removeDeadReadyRecord(paths, installId);
    let cleared: Record<string, unknown> = {};
    if (confirmAbsent !== undefined) {
      const clear = clearCreationConfirmedAbsent({
        installId,
        ledgerPath: paths.ledgerFile,
        containerName: confirmAbsent,
      });
      if (!clear.cleared) {
        return {
          exitCode: EXIT_CONTAINERS,
          body: { ok: false, command: 'cleanup-orphans', confirmAbsent: clear },
        };
      }
      cleared = { confirmAbsent: clear };
    }
    const cleanup = cleanupOwnedContainers({ installId, ledgerPath: paths.ledgerFile });
    return {
      exitCode: containerCleanupSucceeded(cleanup) ? 0 : EXIT_CONTAINERS,
      body: { ok: containerCleanupSucceeded(cleanup), command: 'cleanup-orphans', ...cleared, ...cleanup },
    };
  } finally {
    lock.release();
  }
}

export function verifyHostStopped(projectRoot: string, expectedInstallId?: string): CommandResult {
  const paths = pathsFor(projectRoot);
  if (expectedInstallId !== undefined && !isCanonicalInstallId(expectedInstallId)) {
    throw new Error('--expected-install-id must be a canonical lowercase UUID');
  }
  const installId = expectedInstallId ?? readRequiredInstallId(paths.installIdFile);
  const controller = createHostProcessIdentity(installId);
  const lock = acquireHostLock(paths.lockDir, controller);
  try {
    const ready = readHostReady(paths.readyFile);
    const ownership = inspectContainerOwnership({ installId, ledgerPath: paths.ledgerFile });
    const controlSocketExists = fs.existsSync(paths.controlSocket);
    const ok =
      ready === null &&
      !controlSocketExists &&
      ownership.runtimeContainers.length === 0 &&
      ownership.ledgerContainers.length === 0 &&
      ownership.backingContainers.length === 0 &&
      ownership.remaining.length === 0 &&
      ownership.discoveryErrors.length === 0;
    return {
      exitCode: ok ? 0 : EXIT_CONTAINERS,
      body: { ok, command: 'verify-stopped', ready, controlSocketExists, ...ownership },
    };
  } finally {
    lock.release();
  }
}

export function cancelHostStart(projectRoot: string, installId: string): CommandResult {
  if (!isCanonicalInstallId(installId)) {
    throw new Error('--expected-install-id must be a canonical lowercase UUID');
  }
  const paths = pathsFor(projectRoot);
  const marker = beginHostStartCancellation(path.dirname(paths.installIdFile), installId);
  return { exitCode: 0, body: { ok: true, command: 'cancel-start', installId, marker } };
}

export function allowHostStart(projectRoot: string, installId: string): CommandResult {
  if (!isCanonicalInstallId(installId)) {
    throw new Error('--expected-install-id must be a canonical lowercase UUID');
  }
  const paths = pathsFor(projectRoot);
  clearHostStartCancellation(path.dirname(paths.installIdFile), installId);
  return {
    exitCode: 0,
    body: {
      ok: true,
      command: 'allow-start',
      installId,
      marker: hostStartCancellationPath(path.dirname(paths.installIdFile)),
    },
  };
}

type LifecycleOperation = 'start' | 'stop';

export function acquireLifecycleOperation(
  projectRoot: string,
  ownerPid: number,
  operation: LifecycleOperation,
): CommandResult {
  if (!Number.isInteger(ownerPid) || ownerPid <= 0) throw new Error('--owner-pid must be a positive integer');
  if (operation !== 'start' && operation !== 'stop') throw new Error('--operation must be start or stop');
  const paths = pathsFor(projectRoot);
  const identity = createHostProcessIdentity(LIFECYCLE_OPERATION_LOCK_ID, { pid: ownerPid });
  acquireHostLock(paths.lifecycleOperationLockDir, identity);
  return {
    exitCode: 0,
    body: {
      ok: true,
      command: 'acquire-lifecycle-operation',
      operation,
      ownerPid,
      state: identity.startNonce,
    },
  };
}

export function releaseLifecycleOperation(
  projectRoot: string,
  ownerPid: number,
  transactionToken: string,
): CommandResult {
  if (!Number.isInteger(ownerPid) || ownerPid <= 0) throw new Error('--owner-pid must be a positive integer');
  if (!isCanonicalInstallId(transactionToken)) {
    throw new Error('--transaction-token must be a canonical lowercase UUID');
  }
  const paths = pathsFor(projectRoot);
  const owner = readHostLock(paths.lifecycleOperationLockDir);
  if (!owner) {
    return {
      exitCode: 0,
      body: { ok: true, command: 'release-lifecycle-operation', state: 'already-released' },
    };
  }
  if (
    owner.installId !== LIFECYCLE_OPERATION_LOCK_ID ||
    owner.pid !== ownerPid ||
    owner.startNonce !== transactionToken
  ) {
    throw new Error('Lifecycle operation lock belongs to another repository transaction');
  }
  if (!releaseHostLock(paths.lifecycleOperationLockDir, owner)) {
    throw new Error('Lifecycle operation lock changed before release');
  }
  return { exitCode: 0, body: { ok: true, command: 'release-lifecycle-operation', state: 'released' } };
}

export async function stopCancelledStartHost(
  projectRoot: string,
  cancellationInstallId: string,
  graceSeconds: number,
): Promise<CommandResult> {
  if (!isCanonicalInstallId(cancellationInstallId)) {
    throw new Error('--expected-install-id must be a canonical lowercase UUID');
  }
  const paths = pathsFor(projectRoot);
  const recorded = readHostStartCancellation(path.dirname(paths.installIdFile));
  if (recorded !== cancellationInstallId) {
    throw new Error('The checkout-wide cancellation marker does not belong to this failed-start transaction');
  }
  const owner = readHostLock(paths.lockDir);
  const stopped = owner
    ? await stopHostProcess(projectRoot, { graceSeconds, expectedInstallId: owner.installId })
    : { exitCode: 0, body: { ok: true, command: 'stop-cancelled-host', state: 'already-stopped' } };
  if (stopped.exitCode !== 0) return stopped;

  const replacementIds = new Set<string>([readRequiredInstallId(paths.installIdFile)]);
  if (owner) replacementIds.add(owner.installId);
  replacementIds.delete(cancellationInstallId);
  const replacementCleanup: Array<{ installId: string; cleanup: CommandResult; verification: CommandResult }> = [];
  for (const installId of replacementIds) {
    const cleanup = await cleanupHostOrphans(projectRoot, installId);
    const verification = cleanup.exitCode === 0 ? verifyHostStopped(projectRoot, installId) : cleanup;
    replacementCleanup.push({ installId, cleanup, verification });
    if (cleanup.exitCode !== 0 || verification.exitCode !== 0) {
      return {
        exitCode: cleanup.exitCode !== 0 ? cleanup.exitCode : verification.exitCode,
        body: {
          ok: false,
          command: 'stop-cancelled-host',
          state: 'replacement-cleanup-failed',
          replacementCleanup,
        },
      };
    }
  }
  return { ...stopped, body: { ...stopped.body, replacementCleanup } };
}

export function inspectLegacyContainerOwnership(projectRoot: string): { runtime: string[]; backing: number[] } {
  const legacyId =
    path
      .basename(projectRoot)
      .replace(/[^a-z0-9-]/gi, '-')
      .toLowerCase() || 'nanoclaw';
  let runtime: string[];
  if (CONTAINER_RUNTIME_BIN === 'container') {
    const output = execFileSync(CONTAINER_RUNTIME_BIN, ['list', '--all', '--format', 'json'], {
      encoding: 'utf8',
      timeout: 5000,
      killSignal: 'SIGKILL',
    });
    const rows = JSON.parse(output || '[]') as Array<{
      configuration?: { id?: string; labels?: Record<string, string> };
    }>;
    runtime = rows
      .filter((row) => row.configuration?.labels?.['nanoclaw-install'] === legacyId)
      .map((row) => row.configuration?.id)
      .filter((name): name is string => typeof name === 'string');
  } else {
    runtime = execFileSync(
      CONTAINER_RUNTIME_BIN,
      ['ps', '-a', '--filter', `label=nanoclaw-install=${legacyId}`, '--format', '{{.Names}}'],
      { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' },
    )
      .trim()
      .split('\n')
      .filter(Boolean);
  }
  let backing: number[] = [];
  if (CONTAINER_RUNTIME_BIN === 'container') {
    try {
      backing = execFileSync('pgrep', ['-f', 'container-runtime-linux.*--uuid nanoclaw-v2-'], {
        encoding: 'utf8',
        timeout: 3000,
        killSignal: 'SIGKILL',
      })
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(Number);
    } catch (error) {
      if ((error as { status?: unknown }).status !== 1) throw error;
    }
  }
  return { runtime: [...new Set(runtime)].sort(), backing: [...new Set(backing)].sort((a, b) => a - b) };
}

export function verifyLegacyOwnershipEmpty(projectRoot: string): CommandResult {
  const found = inspectLegacyContainerOwnership(path.resolve(projectRoot));
  const ok = found.runtime.length === 0 && found.backing.length === 0;
  return { exitCode: ok ? 0 : EXIT_CONTAINERS, body: { ok, command: 'verify-legacy-empty', ...found } };
}

function parseArgs(argv: string[]): { command: string; values: Map<string, string>; json: boolean } {
  const [command, ...rest] = argv;
  if (!command) throw new Error('Missing command');
  const values = new Map<string, string>();
  let json = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const value = rest[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    values.set(arg, value);
    index += 1;
  }
  return { command, values, json };
}

function render(result: CommandResult, json: boolean): void {
  if (json) process.stdout.write(`${JSON.stringify(result.body)}\n`);
  else process.stdout.write(`${String(result.body.state ?? (result.body.ok ? 'ok' : 'failed'))}\n`);
}

export async function main(argv = process.argv.slice(2), cwd = process.cwd()): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT_USAGE;
  }
  const projectRoot = parsed.values.get('--project-root') ?? cwd;
  try {
    let result: CommandResult;
    if (parsed.command === 'status') result = inspectHostStatus(projectRoot);
    else if (parsed.command === 'wait-ready') {
      const timeoutSeconds = positiveNumber(parsed.values.get('--timeout-seconds') ?? '1020', '--timeout-seconds');
      const expected = parsed.values.get('--expected-pid');
      const expectedInstallId = parsed.values.get('--expected-install-id');
      if ((expected === undefined) !== (expectedInstallId === undefined)) {
        throw new Error('--expected-pid and --expected-install-id must be provided together');
      }
      result = await waitForHostReady(projectRoot, {
        timeoutSeconds,
        ...(expected ? { expectedPid: positiveInteger(expected, '--expected-pid') } : {}),
        ...(expectedInstallId ? { expectedInstallId } : {}),
      });
    } else if (parsed.command === 'stop-host') {
      const expectedPid = parsed.values.get('--expected-pid');
      const expectedInstallId = parsed.values.get('--expected-install-id');
      if ((expectedPid === undefined) !== (expectedInstallId === undefined)) {
        throw new Error('--expected-pid and --expected-install-id must be provided together');
      }
      result = await stopHostProcess(projectRoot, {
        graceSeconds: positiveNumber(parsed.values.get('--grace-seconds') ?? '240', '--grace-seconds'),
        ...(expectedPid ? { expectedPid: positiveInteger(expectedPid, '--expected-pid') } : {}),
        ...(expectedInstallId ? { expectedInstallId } : {}),
      });
    } else if (parsed.command === 'stop-bound-host') {
      const expectedInstallId = parsed.values.get('--expected-install-id');
      if (!expectedInstallId) throw new Error('--expected-install-id is required');
      if (parsed.values.has('--expected-pid')) throw new Error('stop-bound-host binds the expected installation id');
      result = await stopHostProcess(projectRoot, {
        graceSeconds: positiveNumber(parsed.values.get('--grace-seconds') ?? '240', '--grace-seconds'),
        expectedInstallId,
      });
    } else if (parsed.command === 'stop-cancelled-host') {
      const expectedInstallId = parsed.values.get('--expected-install-id');
      if (!expectedInstallId) throw new Error('--expected-install-id is required');
      result = await stopCancelledStartHost(
        projectRoot,
        expectedInstallId,
        positiveNumber(parsed.values.get('--grace-seconds') ?? '240', '--grace-seconds'),
      );
    } else if (parsed.command === 'cleanup-orphans') {
      result = await cleanupHostOrphans(
        projectRoot,
        parsed.values.get('--expected-install-id'),
        parsed.values.get(CONFIRM_ABSENT_FLAG),
      );
    } else if (parsed.command === 'verify-stopped') {
      result = verifyHostStopped(projectRoot, parsed.values.get('--expected-install-id'));
    } else if (parsed.command === 'cancel-start' || parsed.command === 'allow-start') {
      const expectedInstallId = parsed.values.get('--expected-install-id');
      if (!expectedInstallId) throw new Error('--expected-install-id is required');
      result =
        parsed.command === 'cancel-start'
          ? cancelHostStart(projectRoot, expectedInstallId)
          : allowHostStart(projectRoot, expectedInstallId);
    } else if (parsed.command === 'acquire-lifecycle-operation') {
      const operation = parsed.values.get('--operation');
      if (operation !== 'start' && operation !== 'stop') throw new Error('--operation must be start or stop');
      result = acquireLifecycleOperation(
        projectRoot,
        positiveInteger(parsed.values.get('--owner-pid'), '--owner-pid'),
        operation,
      );
    } else if (parsed.command === 'release-lifecycle-operation') {
      const transactionToken = parsed.values.get('--transaction-token');
      if (!transactionToken) throw new Error('--transaction-token is required');
      result = releaseLifecycleOperation(
        projectRoot,
        positiveInteger(parsed.values.get('--owner-pid'), '--owner-pid'),
        transactionToken,
      );
    } else if (parsed.command === 'verify-legacy-empty') result = verifyLegacyOwnershipEmpty(projectRoot);
    else throw new Error(`Unknown command: ${parsed.command}`);
    render(result, parsed.json);
    return result.exitCode;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (parsed.json)
      process.stdout.write(`${JSON.stringify({ ok: false, command: parsed.command, error: message })}\n`);
    else process.stderr.write(`${message}\n`);
    return /install id/i.test(message) ? EXIT_INSTALL_ID : EXIT_IDENTITY;
  }
}

function invokedAsMain(): boolean {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    return fs.realpathSync(invoked) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedAsMain()) {
  process.exitCode = await main();
}
