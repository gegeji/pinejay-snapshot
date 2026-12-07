import fs from 'node:fs';
import path from 'node:path';

import {
  isHostProcessIdentity,
  matchProcessIdentity,
  sameHostProcessIdentity,
  type HostProcessIdentity,
  type ProcessIdentityMatch,
} from './process-identity.js';

export interface HostLockHandle {
  readonly identity: HostProcessIdentity;
  readonly lockDir: string;
  release(): boolean;
}

export class HostLockContentionError extends Error {
  readonly name = 'HostLockContentionError';
}

export function isHostLockContention(error: unknown): error is HostLockContentionError {
  return error instanceof HostLockContentionError;
}

export interface HostLockDependencies {
  matchProcess?: (identity: HostProcessIdentity) => ProcessIdentityMatch;
}

function ownerPath(lockDir: string): string {
  return path.join(lockDir, 'owner.json');
}

export function readHostLock(lockDir: string): HostProcessIdentity | null {
  let source: string;
  try {
    source = fs.readFileSync(ownerPath(lockDir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !fs.existsSync(lockDir)) return null;
    throw new Error(`NanoClaw host lock exists without a readable owner: ${lockDir}`, { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw new Error(`NanoClaw host lock owner is not valid JSON: ${lockDir}`, { cause: error });
  }
  if (!isHostProcessIdentity(parsed)) {
    throw new Error(`NanoClaw host lock owner has an invalid process identity: ${lockDir}`);
  }
  return parsed;
}

function removePrivateDirectory(directory: string): void {
  try {
    fs.rmSync(directory, { recursive: true, force: true });
  } catch {}
}

export function releaseHostLock(lockDir: string, identity: HostProcessIdentity): boolean {
  const owner = readHostLock(lockDir);
  if (!owner || !sameHostProcessIdentity(owner, identity)) return false;
  const releasedDir = `${lockDir}.released.${identity.startNonce}`;
  fs.renameSync(lockDir, releasedDir);
  removePrivateDirectory(releasedDir);
  return true;
}

function isRenameConflict(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EPERM';
}

function writeContender(contenderDir: string, identity: HostProcessIdentity): void {
  fs.mkdirSync(contenderDir, { mode: 0o700 });
  fs.writeFileSync(ownerPath(contenderDir), `${JSON.stringify(identity)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
    flag: 'wx',
  });
}

function createReclaimMarker(reclaimPath: string, identity: HostProcessIdentity): number {
  let fd: number | undefined;
  try {
    fd = fs.openSync(reclaimPath, 'wx', 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(identity)}\n`, 'utf8');
    return fd;
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
      try {
        fs.unlinkSync(reclaimPath);
      } catch {}
    }
    throw error;
  }
}

function acquireReclaimMarker(
  reclaimPath: string,
  identity: HostProcessIdentity,
  matchProcess: (identity: HostProcessIdentity) => ProcessIdentityMatch,
): number {
  try {
    return createReclaimMarker(reclaimPath, identity);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }

  let recorded: unknown;
  try {
    recorded = JSON.parse(fs.readFileSync(reclaimPath, 'utf8'));
  } catch (error) {
    throw new Error(`NanoClaw host lock reclaim marker is unreadable: ${reclaimPath}`, { cause: error });
  }
  if (!isHostProcessIdentity(recorded)) {
    throw new Error(`NanoClaw host lock reclaim marker has an invalid process identity: ${reclaimPath}`);
  }
  if (recorded.installId !== identity.installId) {
    throw new Error(`NanoClaw host lock reclaim belongs to another installation: ${recorded.installId}`);
  }
  const processMatch = matchProcess(recorded);
  if (processMatch.status === 'running') {
    throw new HostLockContentionError(`NanoClaw host lock is being checked by PID ${recorded.pid}: ${reclaimPath}`);
  }
  if (processMatch.status === 'unknown') {
    throw new Error(`Cannot verify NanoClaw host lock reclaimer PID ${recorded.pid}: ${processMatch.error}`);
  }

  const staleReclaimPath = `${reclaimPath}.stale.${identity.startNonce}`;
  try {
    fs.renameSync(reclaimPath, staleReclaimPath);
  } catch (error) {
    throw new HostLockContentionError(`Another NanoClaw starter changed the reclaim marker: ${reclaimPath}`, {
      cause: error,
    });
  }
  removePrivateDirectory(staleReclaimPath);
  try {
    return createReclaimMarker(reclaimPath, identity);
  } catch (error) {
    throw new HostLockContentionError(`Another NanoClaw starter acquired the reclaim marker first: ${reclaimPath}`, {
      cause: error,
    });
  }
}

export function acquireHostLock(
  lockDir: string,
  identity: HostProcessIdentity,
  dependencies: HostLockDependencies = {},
): HostLockHandle {
  if (!isHostProcessIdentity(identity)) throw new Error('Cannot acquire host lock with an invalid process identity');
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });

  const contenderDir = `${lockDir}.contender.${identity.pid}.${identity.startNonce}`;
  const reclaimPath = `${lockDir}.reclaim`;
  const quarantineDir = `${lockDir}.stale.${identity.startNonce}`;
  removePrivateDirectory(contenderDir);
  writeContender(contenderDir, identity);

  const claimPreparedContender = (): boolean => {
    if (fs.existsSync(reclaimPath)) return false;
    try {
      fs.renameSync(contenderDir, lockDir);
      return true;
    } catch (error) {
      if (isRenameConflict(error)) return false;
      throw error;
    }
  };

  try {
    if (!claimPreparedContender()) {
      let reclaimFd: number;
      try {
        reclaimFd = acquireReclaimMarker(reclaimPath, identity, dependencies.matchProcess ?? matchProcessIdentity);
      } catch (error) {
        throw new HostLockContentionError(`NanoClaw host lock is being checked by another starter: ${lockDir}`, {
          cause: error,
        });
      }
      try {
        const owner = readHostLock(lockDir);
        if (owner) {
          if (owner.installId !== identity.installId) {
            throw new Error(`NanoClaw host lock belongs to another installation: ${owner.installId}`);
          }
          const processMatch = (dependencies.matchProcess ?? matchProcessIdentity)(owner);
          if (processMatch.status === 'running') {
            throw new HostLockContentionError(`NanoClaw is already running as PID ${owner.pid}`);
          }
          if (processMatch.status === 'unknown') {
            throw new Error(`Cannot verify NanoClaw host lock owner PID ${owner.pid}: ${processMatch.error}`);
          }
          try {
            fs.renameSync(lockDir, quarantineDir);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            throw new HostLockContentionError(`NanoClaw host lock was released during inspection: ${lockDir}`, {
              cause: error,
            });
          }
        }
        try {
          fs.renameSync(contenderDir, lockDir);
        } catch (error) {
          throw new HostLockContentionError(`Another NanoClaw starter acquired the host lock first: ${lockDir}`, {
            cause: error,
          });
        }
        removePrivateDirectory(quarantineDir);
      } finally {
        fs.closeSync(reclaimFd);
        try {
          fs.unlinkSync(reclaimPath);
        } catch {}
      }
    }
  } finally {
    if (fs.existsSync(contenderDir)) removePrivateDirectory(contenderDir);
  }

  let released = false;
  return {
    identity,
    lockDir,
    release(): boolean {
      if (released) return false;
      if (!releaseHostLock(lockDir, identity)) return false;
      released = true;
      return true;
    },
  };
}
