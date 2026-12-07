#!/usr/bin/env tsx
import { spawn } from 'node:child_process';
import path from 'node:path';

import { acquireProtectedHostMaintenanceLease } from '../src/shared/host-runtime/maintenance-lock.js';
import {
  parseHostMaintenanceOperationJson,
  resolveHostMaintenanceWorker,
  sanitizedMaintenanceEnvironment,
} from '../src/shared/host-runtime/maintenance-command.js';
import {
  MaintenanceDescendantTracker,
  observeProcessTable,
  type TrackedProcessIdentity,
} from '../src/shared/host-runtime/process-identity.js';

function valueAfter(argv: string[], flag: string): string {
  const index = argv.indexOf(flag);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value || value.startsWith('--')) throw new Error(`Missing ${flag}`);
  return value;
}

const argv = process.argv.slice(2);
if (argv.length !== 4 || argv[0] !== '--project-root' || argv[2] !== '--operation-json') {
  throw new Error('Maintenance worker accepts only --project-root and --operation-json');
}
const projectRoot = path.resolve(valueAfter(argv, '--project-root'));
const operation = parseHostMaintenanceOperationJson(valueAfter(argv, '--operation-json'));
if (operation.kind === 'rollback') throw new Error('Rollback must use the dedicated fixed Stage 4e worker');
const { command, args: commandArgs } = resolveHostMaintenanceWorker(projectRoot, operation);

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitForStoppedRoot(pid: number): Promise<TrackedProcessIdentity> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const observation = observeProcessTable();
    if (observation.status === 'unknown') {
      throw new Error(`Cannot establish maintenance command identity: ${observation.error}`);
    }
    const root = observation.processes.find((entry) => entry.pid === pid);
    if (root?.stopped) return { pid: root.pid, pidStartedAt: root.pidStartedAt };
    if (!root) throw new Error('Maintenance command gate exited before identity tracking began');
    await delay(5);
  }
  throw new Error('Timed out establishing the stopped maintenance command identity');
}

async function runObservedCommand(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const child = spawn(
    '/bin/sh',
    ['-c', 'kill -STOP "$$"; exec "$@"', 'nanoclaw-maintenance-command', command, ...commandArgs],
    {
      cwd: projectRoot,
      stdio: 'inherit',
      env: sanitizedMaintenanceEnvironment(),
    },
  );
  if (!child.pid) throw new Error(`Could not start maintenance command: ${command}`);
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const tracker = new MaintenanceDescendantTracker(await waitForStoppedRoot(child.pid));
  tracker.sample();
  process.kill(child.pid, 'SIGCONT');

  let trackingError: unknown;
  const sample = (): void => {
    if (trackingError !== undefined) return;
    try {
      tracker.sample();
    } catch (error) {
      trackingError = error;
    }
  };
  const polling = setInterval(sample, 5);
  const result = await exit;
  clearInterval(polling);
  sample();
  if (trackingError !== undefined) throw trackingError;

  let emptySamples = 0;
  while (emptySamples < 2) {
    const live = tracker.sample();
    emptySamples = live.length === 0 ? emptySamples + 1 : 0;
    if (emptySamples < 2) await delay(25);
  }
  return result;
}

const lease = acquireProtectedHostMaintenanceLease(projectRoot);
let releaseAllowed = false;
try {
  lease.assertOwned();
  const result = await runObservedCommand();
  lease.assertOwned();
  releaseAllowed = true;
  if (result.signal) throw new Error(`${command} exited from ${result.signal}`);
  if (result.code !== 0) {
    throw new Error(`${command} ${commandArgs.join(' ')} failed with exit ${String(result.code)}`);
  }
} finally {
  if (releaseAllowed && !lease.release()) {
    throw new Error('Host maintenance lease was retained because ownership changed or a mutation writer remains');
  }
}
