import { randomBytes } from 'node:crypto';
import path from 'node:path';

import { installDataDir } from '../storage/install-paths.js';

import { acquireHostLock, readHostLock, type HostLockHandle } from './host-lock.js';
import { readRequiredInstallId } from '../installation/install-id.js';
import {
  createHostProcessIdentity,
  hashMaintenanceCapability,
  MAINTENANCE_CAPABILITY_ENV,
  matchProcessIdentity,
  observeProcessesWithMaintenanceCapability,
  observeProcessesUnderRoot,
  observeProcessGroupExcept,
  observeProcessGroupId,
  sameHostProcessIdentity,
  type HostProcessIdentity,
} from './process-identity.js';
import { readHostReady, removeHostReadyIfOwned } from './ready-file.js';
import { log } from '../log.js';

export interface HostMaintenanceLease {
  readonly identity: HostProcessIdentity;
  assertOwned(): void;
  release(): boolean;
}

export function createHostMaintenanceCapability(): string {
  return randomBytes(32).toString('hex');
}

function requiredMaintenanceCapability(): { sha256: string } {
  const value = process.env[MAINTENANCE_CAPABILITY_ENV];
  if (!value || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error('Protected maintenance capability is missing or invalid');
  }
  return { sha256: hashMaintenanceCapability(value) };
}

function assertMaintenanceCapability(identity: HostProcessIdentity): void {
  if (!identity.maintenanceCapabilitySha256) {
    throw new Error('Host lock has no protected maintenance capability');
  }
  if (requiredMaintenanceCapability().sha256 !== identity.maintenanceCapabilitySha256) {
    throw new Error('Protected maintenance capability does not match the Host lock');
  }
}

export function assertRunningUnderHostMaintenanceLease(projectRoot: string): HostProcessIdentity {
  const root = path.resolve(projectRoot);
  const lockDir = path.join(installDataDir(root), 'host-runtime.lock');
  const identity = readHostLock(lockDir);
  if (!identity) throw new Error('Protected maintenance worker has no Host maintenance lock');
  if (
    identity.maintenanceProcessGroupId === undefined ||
    identity.maintenanceProjectRoot === undefined ||
    path.resolve(identity.maintenanceProjectRoot) !== root
  ) {
    throw new Error('Host lock is not a protected maintenance lease for this checkout');
  }
  assertMaintenanceCapability(identity);
  const currentGroup = observeProcessGroupId(process.pid);
  if (currentGroup.status !== 'running') {
    throw new Error(
      currentGroup.status === 'unknown'
        ? `Cannot prove protected worker process group: ${currentGroup.error}`
        : 'Protected worker process is no longer running',
    );
  }
  if (
    currentGroup.processGroupId !== identity.maintenanceProcessGroupId ||
    identity.pid !== identity.maintenanceProcessGroupId
  ) {
    throw new Error('Protected worker is outside the Host maintenance lease process group');
  }
  const owner = matchProcessIdentity(identity);
  if (owner.status !== 'running') {
    throw new Error(
      owner.status === 'unknown'
        ? `Cannot verify Host maintenance lease owner: ${owner.error}`
        : 'Host maintenance lease owner is no longer running',
    );
  }
  return identity;
}

const GROUP_RELEASE_POLL_ATTEMPTS = 12;
const GROUP_RELEASE_POLL_MS = 25;
const groupReleaseWaitArray = new Int32Array(new SharedArrayBuffer(4));

function waitForProtectedWritersToExit(identity: HostProcessIdentity): boolean {
  if (identity.maintenanceProcessGroupId === undefined) return true;
  const baselinePids = identity.maintenanceBaselinePids ?? [identity.pid, process.pid];
  const projectRoot = identity.maintenanceProjectRoot;
  const projectBaselinePids = identity.maintenanceBaselineProjectPids ?? baselinePids;
  const capabilitySha256 = identity.maintenanceCapabilitySha256;
  const capabilityBaselinePids = identity.maintenanceBaselineCapabilityPids ?? baselinePids;
  let consecutiveEmptySamples = 0;
  for (let attempt = 0; attempt < GROUP_RELEASE_POLL_ATTEMPTS; attempt += 1) {
    const writers = observeProcessGroupExcept(identity.maintenanceProcessGroupId, baselinePids);
    if (writers.status === 'unknown') {
      throw new Error(`Cannot prove maintenance process group is free of writers: ${writers.error}`);
    }
    const detachedWriters = projectRoot
      ? observeProcessesUnderRoot(projectRoot, projectBaselinePids)
      : { status: 'unknown' as const, error: 'Protected maintenance identity has no project root' };
    if (detachedWriters.status === 'running') {
      log.info('Maintenance release: unrelated checkout processes observed (not blocking)', {
        projectRoot,
        pids: detachedWriters.pids,
      });
    }
    if (writers.status === 'running') {
      consecutiveEmptySamples = 0;
    } else {
      const capableWriters = capabilitySha256
        ? observeProcessesWithMaintenanceCapability(capabilitySha256, capabilityBaselinePids, {}, identity.pidStartedAt)
        : { status: 'unknown' as const, error: 'Protected maintenance identity has no capability digest' };
      if (capableWriters.status === 'unknown') {
        throw new Error(`Cannot prove maintenance capability is free of writers: ${capableWriters.error}`);
      }
      if (capableWriters.status === 'missing') {
        consecutiveEmptySamples += 1;
        if (consecutiveEmptySamples === 2) return true;
      } else {
        consecutiveEmptySamples = 0;
      }
    }
    if (attempt + 1 < GROUP_RELEASE_POLL_ATTEMPTS) {
      Atomics.wait(groupReleaseWaitArray, 0, 0, GROUP_RELEASE_POLL_MS);
    }
  }
  return false;
}

function acquireHostMaintenanceLeaseImpl(
  projectRoot: string,
  options: { ownerPid?: number; protectProcessGroup?: boolean } = {},
): HostMaintenanceLease {
  const dataDir = installDataDir(projectRoot);
  const installId = readRequiredInstallId(path.join(dataDir, 'install-id'));
  const ownerPid = options.ownerPid ?? process.pid;
  const baseIdentity = createHostProcessIdentity(installId, { pid: ownerPid });
  let identity: HostProcessIdentity = baseIdentity;
  if (options.protectProcessGroup) {
    const capability = requiredMaintenanceCapability();
    const group = observeProcessGroupId(ownerPid);
    if (group.status !== 'running') {
      throw new Error(
        group.status === 'unknown'
          ? `Cannot establish maintenance process group for PID ${ownerPid}: ${group.error}`
          : `Cannot establish maintenance process group for missing PID ${ownerPid}`,
      );
    }
    if (group.processGroupId !== ownerPid) {
      throw new Error(
        `Maintenance mutation must own a private process group: PID ${ownerPid}, PGID ${group.processGroupId}`,
      );
    }
    const baseline = observeProcessGroupExcept(group.processGroupId, []);
    if (baseline.status !== 'running' || !baseline.pids?.includes(ownerPid)) {
      throw new Error(
        baseline.status === 'unknown'
          ? `Cannot enumerate maintenance process group ${group.processGroupId}: ${baseline.error}`
          : `Maintenance process group ${group.processGroupId} does not contain owner PID ${ownerPid}`,
      );
    }
    const root = path.resolve(projectRoot);
    const rootedBaseline = observeProcessesUnderRoot(root, []);
    if (rootedBaseline.status === 'unknown') {
      throw new Error(`Cannot enumerate maintenance checkout processes: ${rootedBaseline.error}`);
    }
    const rootedBaselinePids = rootedBaseline.status === 'running' ? (rootedBaseline.pids ?? []) : [];
    const capabilityBaseline = observeProcessesWithMaintenanceCapability(
      capability.sha256,
      [],
      {},
      baseIdentity.pidStartedAt,
    );
    if (capabilityBaseline.status !== 'running' || !capabilityBaseline.pids?.includes(process.pid)) {
      throw new Error(
        capabilityBaseline.status === 'unknown'
          ? `Cannot enumerate protected maintenance capability processes: ${capabilityBaseline.error}`
          : 'Protected maintenance capability is not observable on the lease holder',
      );
    }
    identity = {
      ...baseIdentity,
      maintenanceProcessGroupId: group.processGroupId,
      maintenanceBaselinePids: [...new Set(baseline.pids)].sort((left, right) => left - right),
      maintenanceProjectRoot: root,
      maintenanceBaselineProjectPids: [...new Set(rootedBaselinePids)].sort((left, right) => left - right),
      maintenanceCapabilitySha256: capability.sha256,
      maintenanceBaselineCapabilityPids: [
        ...new Set([ownerPid, process.pid, ...capabilityBaseline.pids.filter((pid) => baseline.pids?.includes(pid))]),
      ].sort((left, right) => left - right),
    };
  }
  const lockDir = path.join(dataDir, 'host-runtime.lock');
  const lock: HostLockHandle = acquireHostLock(lockDir, identity);

  try {
    const ready = readHostReady(path.join(dataDir, 'host-ready.json'));
    if (ready) {
      if (ready.installId !== installId) {
        throw new Error('Host ready record belongs to a different installation');
      }
      const match = matchProcessIdentity(ready);
      if (match.status === 'running') {
        throw new Error(`Host ready record still identifies a live process: PID ${ready.pid}`);
      }
      if (match.status === 'unknown') {
        throw new Error(`Cannot verify Host ready process: ${match.error}`);
      }
      removeHostReadyIfOwned(path.join(dataDir, 'host-ready.json'), ready);
    }
  } catch (error) {
    lock.release();
    throw error;
  }

  return {
    identity,
    assertOwned(): void {
      const current = readHostLock(lockDir);
      if (!current || !sameHostProcessIdentity(current, identity)) {
        throw new Error('Host maintenance lock ownership changed during the operation');
      }
      if (identity.maintenanceCapabilitySha256) assertMaintenanceCapability(identity);
      const match = matchProcessIdentity(identity);
      if (match.status !== 'running') {
        throw new Error(
          match.status === 'unknown'
            ? `Cannot verify Host maintenance process: ${match.error}`
            : 'Host maintenance process identity is no longer current',
        );
      }
    },
    release(): boolean {
      if (!waitForProtectedWritersToExit(identity)) return false;
      return lock.release();
    },
  };
}

export function acquireHostMaintenanceLease(
  projectRoot: string,
  options: { ownerPid?: number } = {},
): HostMaintenanceLease {
  return acquireHostMaintenanceLeaseImpl(projectRoot, { ownerPid: options.ownerPid });
}

export function acquireProtectedHostMaintenanceLease(
  projectRoot: string,
  options: { ownerPid?: number } = {},
): HostMaintenanceLease {
  return acquireHostMaintenanceLeaseImpl(projectRoot, { ...options, protectProcessGroup: true });
}
