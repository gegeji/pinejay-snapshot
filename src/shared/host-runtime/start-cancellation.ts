import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { isCanonicalInstallId, readRequiredInstallId } from '../installation/install-id.js';
import { acquireHostLock, isHostLockContention, type HostLockHandle } from './host-lock.js';
import { createHostProcessIdentity, type HostProcessIdentity } from './process-identity.js';

const CANCELLATION_DIRECTORY = 'host-start-cancelled';
const CANCELLATION_MUTATION_LOCK = 'host-start-cancellation-mutation.lock';
const CANCELLATION_MUTATION_LOCK_ID = '00000000-0000-0000-0000-000000000001';

class HostStartCancellationOwnershipConflictError extends Error {}

function requireInstallId(installId: string, description: string): void {
  if (!isCanonicalInstallId(installId)) throw new Error(`${description} must be a canonical lowercase UUID`);
}

function cancellationDirectory(dataDir: string): string {
  return path.join(path.resolve(dataDir), CANCELLATION_DIRECTORY);
}

function cancellationMutationLockPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), CANCELLATION_MUTATION_LOCK);
}

function acquireCancellationMutationLock(dataDir: string): HostLockHandle {
  const lockPath = cancellationMutationLockPath(dataDir);
  const deadline = Date.now() + 5_000;
  const waiter = new Int32Array(new SharedArrayBuffer(4));
  const identity = createHostProcessIdentity(CANCELLATION_MUTATION_LOCK_ID);
  while (true) {
    try {
      return acquireHostLock(lockPath, identity);
    } catch (error) {
      if (!isHostLockContention(error) || Date.now() >= deadline) throw error;
      Atomics.wait(waiter, 0, 0, 10);
    }
  }
}

function withCancellationMutationLock<T>(dataDir: string, operation: () => T): T {
  const lock = acquireCancellationMutationLock(dataDir);
  let operationFailed = false;
  try {
    return operation();
  } catch (error) {
    operationFailed = true;
    throw error;
  } finally {
    try {
      // eslint-disable-next-line no-unsafe-finally -- see the guard below
      if (!lock.release()) throw new Error('Host start cancellation mutation ownership changed before release');
    } catch (error) {
      // eslint-disable-next-line no-unsafe-finally
      if (!operationFailed) throw error;
    }
  }
}

export function hostStartCancellationPath(dataDir: string): string {
  return path.join(cancellationDirectory(dataDir), 'active');
}

function assertPrivateDirectory(directory: string): void {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Host start cancellation path is not a real directory: ${directory}`);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(`Host start cancellation directory must not be accessible by group or other users: ${directory}`);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`Host start cancellation directory is not owned by the current user: ${directory}`);
  }
}

function assertOrdinaryMarkerStat(stat: fs.Stats, markerPath: string): void {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw new Error(`Host start cancellation marker is not one ordinary file: ${markerPath}`);
  }
  if ((stat.mode & 0o177) !== 0) {
    throw new Error(`Host start cancellation marker has unsafe permissions: ${markerPath}`);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`Host start cancellation marker is not owned by the current user: ${markerPath}`);
  }
}

function assertOrdinaryMarker(markerPath: string): void {
  assertOrdinaryMarkerStat(fs.lstatSync(markerPath), markerPath);
}

function ensureCancellationDirectory(dataDir: string): string {
  const directory = cancellationDirectory(dataDir);
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  assertPrivateDirectory(directory);
  return directory;
}

function markerInstallId(markerPath: string): string {
  const fd = fs.openSync(markerPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let source: string;
  try {
    assertOrdinaryMarkerStat(fs.fstatSync(fd), markerPath);
    source = fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  if (!source.endsWith('\n') || source.slice(0, -1).includes('\n')) {
    throw new Error('Host start cancellation marker content must be one canonical lowercase UUID and LF');
  }
  const installId = source.slice(0, -1);
  requireInstallId(installId, 'Host start cancellation marker content');
  return installId;
}

function fsyncDirectory(directory: string): void {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function writeCompletePrivateMarker(directory: string, installId: string): string {
  const tempPath = path.join(directory, `.active.tmp.${process.pid}.${randomUUID()}`);
  const payload = Buffer.from(`${installId}\n`, 'utf8');
  let fd: number | undefined;
  let complete = false;
  try {
    fd = fs.openSync(
      tempPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
      0o600,
    );
    const written = fs.writeSync(fd, payload, 0, payload.length, null);
    if (written !== payload.length) {
      throw new Error(`Host start cancellation temporary marker short write (${written}/${payload.length})`);
    }
    fs.fsyncSync(fd);
    assertOrdinaryMarker(tempPath);
    if (markerInstallId(tempPath) !== installId) {
      throw new Error('Host start cancellation temporary marker failed verification');
    }
    complete = true;
    return tempPath;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (!complete) {
      try {
        fs.unlinkSync(tempPath);
      } catch {}
    }
  }
}

function publishCancellationMarker(directory: string, markerPath: string, tempPath: string, installId: string): void {
  try {
    fs.linkSync(tempPath, markerPath);
    fsyncDirectory(directory);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }

  try {
    const recorded = markerInstallId(markerPath);
    if (recorded === installId) return;
    throw new HostStartCancellationOwnershipConflictError(
      'Host start cancellation marker belongs to another failed-start transaction',
    );
  } catch (error) {
    if (error instanceof HostStartCancellationOwnershipConflictError) throw error;
  }

  const existing = fs.lstatSync(markerPath);
  if (existing.isDirectory() && !existing.isSymbolicLink()) {
    throw new Error('Host start cancellation marker directory cannot be repaired atomically');
  }
  fs.renameSync(tempPath, markerPath);
  fsyncDirectory(directory);
}

export function beginHostStartCancellation(dataDir: string, installId: string): string {
  requireInstallId(installId, 'Host start cancellation install id');
  return withCancellationMutationLock(dataDir, () => {
    const markerPath = hostStartCancellationPath(dataDir);
    const directory = ensureCancellationDirectory(dataDir);
    let tempPath: string | undefined;
    let published = false;
    try {
      tempPath = writeCompletePrivateMarker(directory, installId);
      publishCancellationMarker(directory, markerPath, tempPath, installId);
      published = true;
    } finally {
      if (tempPath !== undefined) {
        try {
          fs.unlinkSync(tempPath);
          fsyncDirectory(directory);
        } catch (error) {
          // eslint-disable-next-line no-unsafe-finally
          if (published && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
    }
    if (markerInstallId(markerPath) !== installId) {
      throw new HostStartCancellationOwnershipConflictError(
        'Host start cancellation marker belongs to another failed-start transaction',
      );
    }
    return markerPath;
  });
}

export function clearHostStartCancellation(dataDir: string, installId: string): void {
  requireInstallId(installId, 'Host start cancellation install id');
  withCancellationMutationLock(dataDir, () => {
    const markerPath = hostStartCancellationPath(dataDir);
    try {
      assertOrdinaryMarker(markerPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (markerInstallId(markerPath) !== installId) {
      throw new HostStartCancellationOwnershipConflictError(
        'Host start cancellation marker belongs to another failed-start transaction',
      );
    }
    fs.unlinkSync(markerPath);
    fsyncDirectory(cancellationDirectory(dataDir));
  });
}

export function readHostStartCancellation(dataDir: string): string | null {
  const markerPath = path.join(cancellationDirectory(dataDir), 'active');
  try {
    assertPrivateDirectory(cancellationDirectory(dataDir));
    return markerInstallId(markerPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function isHostStartCancelled(dataDir: string): boolean {
  const directory = cancellationDirectory(dataDir);
  try {
    assertPrivateDirectory(directory);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  try {
    fs.lstatSync(path.join(directory, 'active'));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

export function readBoundHostInstallId(dataDir: string, expectedInstallId: string | undefined): string {
  if (!expectedInstallId) throw new Error('NANOCLAW_INSTALL_ID is required to start the NanoClaw Host');
  requireInstallId(expectedInstallId, 'NANOCLAW_INSTALL_ID');
  const installId = readRequiredInstallId(path.join(path.resolve(dataDir), 'install-id'));
  if (installId !== expectedInstallId) {
    throw new Error(`NanoClaw installation id changed before Host lock acquisition (expected ${expectedInstallId})`);
  }
  return installId;
}

export type HostStartOwnership =
  | { cancelled: true; stage: 'before-install-binding' | 'after-lock-acquisition' }
  | {
      cancelled: false;
      installId: string;
      identity: HostProcessIdentity;
      lock: HostLockHandle;
    };

export function acquireHostStartOwnership(
  dataDir: string,
  lockDir: string,
  expectedInstallId: string | undefined,
): HostStartOwnership {
  if (isHostStartCancelled(dataDir)) return { cancelled: true, stage: 'before-install-binding' };
  const installId = readBoundHostInstallId(dataDir, expectedInstallId);
  const identity = createHostProcessIdentity(installId);
  const lock = acquireHostLock(lockDir, identity);
  if (isHostStartCancelled(dataDir)) {
    lock.release();
    return { cancelled: true, stage: 'after-lock-acquisition' };
  }
  return { cancelled: false, installId, identity, lock };
}
