#!/usr/bin/env tsx
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { installDataDir } from '../src/shared/storage/install-paths.js';

import { advanceMaintenanceHolder } from '../src/shared/host-runtime/maintenance-holder.js';
import { readHostLock } from '../src/shared/host-runtime/host-lock.js';
import { acquireProtectedHostMaintenanceLease } from '../src/shared/host-runtime/maintenance-lock.js';
import { observeProcessStart, sameHostProcessIdentity } from '../src/shared/host-runtime/process-identity.js';

function valueAfter(argv: string[], flag: string): string {
  const index = argv.indexOf(flag);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value || value.startsWith('--')) throw new Error(`Missing ${flag}`);
  return value;
}

const projectRoot = path.resolve(valueAfter(process.argv.slice(2), '--project-root'));
const readyFile = path.resolve(valueAfter(process.argv.slice(2), '--ready-file'));
const ownerPid = Number(valueAfter(process.argv.slice(2), '--owner-pid'));
if (!Number.isInteger(ownerPid) || ownerPid <= 0) throw new Error('--owner-pid must be a positive integer');
const lease = acquireProtectedHostMaintenanceLease(projectRoot, { ownerPid });
const lockDir = path.join(installDataDir(projectRoot), 'host-runtime.lock');
const expectedOwnerFile = path.join(path.dirname(readyFile), 'expected-owner.json');
const expectedGenerationFile = path.join(path.dirname(readyFile), 'expected-lock-generation');

function ordinaryLockGeneration(): string {
  const lockStat = fs.lstatSync(lockDir, { bigint: true });
  if (!lockStat.isDirectory() || lockStat.isSymbolicLink()) {
    throw new Error('Host maintenance lock path is not an ordinary directory');
  }
  return `${lockStat.dev}:${lockStat.ino}`;
}

const lockGeneration = ordinaryLockGeneration();
let finished = false;
let ownershipCheck: NodeJS.Timeout | undefined;
let lastDiagnostic = '';

function terminateInstallerGroup(reason: string): never {
  process.stderr.write(`${reason}\n`);
  try {
    process.kill(-ownerPid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      process.stderr.write(`Could not stop the protected installer group: ${String(error)}\n`);
    }
  }
  finish(1, false);
  throw new Error('unreachable');
}

function finish(exitCode: number, release = true): void {
  if (finished) return;
  finished = true;
  if (ownershipCheck) clearInterval(ownershipCheck);
  try {
    fs.rmSync(readyFile, { force: true });
    fs.rmSync(expectedOwnerFile, { force: true });
    fs.rmSync(expectedGenerationFile, { force: true });
    if (release && !lease.release()) {
      throw new Error('Host maintenance lease was retained because ownership changed or a mutation writer remains');
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
  process.exit(exitCode);
}

try {
  process.once('SIGTERM', () => finish(0));
  process.once('SIGINT', () => finish(130));

  fs.mkdirSync(path.dirname(readyFile), { recursive: true, mode: 0o700 });
  const temporary = `${readyFile}.${process.pid}.${randomUUID()}.tmp`;
  const temporaryOwner = `${expectedOwnerFile}.${process.pid}.${randomUUID()}.tmp`;
  const temporaryGeneration = `${expectedGenerationFile}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryOwner, `${JSON.stringify(lease.identity)}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
    lease.assertOwned();
    fs.renameSync(temporaryOwner, expectedOwnerFile);
    fs.writeFileSync(temporaryGeneration, `${lockGeneration}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
    lease.assertOwned();
    fs.renameSync(temporaryGeneration, expectedGenerationFile);
    fs.writeFileSync(
      temporary,
      `${JSON.stringify({ holderPid: process.pid, ownerPid, identity: lease.identity, lockGeneration })}\n`,
      {
        mode: 0o600,
        flag: 'wx',
      },
    );
    lease.assertOwned();
    fs.renameSync(temporary, readyFile);
  } finally {
    fs.rmSync(temporary, { force: true });
    fs.rmSync(temporaryOwner, { force: true });
    fs.rmSync(temporaryGeneration, { force: true });
  }

  ownershipCheck = setInterval(() => {
    try {
      if (ordinaryLockGeneration() !== lockGeneration) {
        terminateInstallerGroup('Host maintenance lock directory generation changed while the holder was active');
      }
      const recordedOwner = readHostLock(lockDir);
      if (!recordedOwner || !sameHostProcessIdentity(recordedOwner, lease.identity)) {
        terminateInstallerGroup('Host maintenance lock ownership changed while the holder was active');
      }
      const owner = observeProcessStart(ownerPid);
      const tick = advanceMaintenanceHolder(owner, lease.identity.pidStartedAt, () => lease.release());
      if (tick.state === 'owner-running') {
        lastDiagnostic = '';
        return;
      }
      if (tick.state === 'released') {
        finish(0, false);
        return;
      }
      const diagnostic =
        tick.state === 'owner-unknown'
          ? `Cannot verify Host maintenance launcher; retaining the lease and retrying: ${tick.error}`
          : `Host maintenance launcher exited; retaining the lease until protected writers stop${tick.error ? `: ${tick.error}` : ''}`;
      if (diagnostic !== lastDiagnostic) {
        process.stderr.write(`${diagnostic}\n`);
        lastDiagnostic = diagnostic;
      }
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      finish(1, false);
    }
  }, 50);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  finish(1);
}
