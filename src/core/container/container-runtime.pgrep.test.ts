import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  clearCreationConfirmedAbsent,
  containerNamePrefix,
  readStartedContainerLedger,
  recordContainerBeforeSpawn,
  type ContainerOwnershipOperations,
} from './container-ownership.js';
import { listCreationWrapperPids } from './container-runtime.js';

// Runs the real pgrep against real child processes, on macOS and on Linux. The
// other container tests replace pgrep, so they cannot see how the system
// binary parses a pattern that starts with `--name`.

const CONFIRM_ABSENT = '--confirm-absent';
const INSTALL_ID = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';
const children: ChildProcess[] = [];
const directories: string[] = [];

async function processWithArgs(args: string[]): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', `process.stdout.write('ready\\n');setInterval(()=>{},1000)`, ...args], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.stdout?.once('data', () => resolve());
    child.once('error', reject);
  });
  return child;
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGKILL');
  await exited;
}

function uniqueName(): string {
  return `${containerNamePrefix(INSTALL_ID)}${randomUUID().slice(0, 8)}.a`;
}

afterEach(async () => {
  await Promise.all(children.splice(0).map(stop));
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('listCreationWrapperPids with the system pgrep', () => {
  it('finds a run wrapper by its exact --name argument and nothing that only resembles it', async () => {
    const name = uniqueName();
    const lookalikes = [
      ['run', '--rm', '--name', `${name}-2`],
      ['run', '--rm', '--name', `x${name}`],
      ['run', '--rm', '--name', name.replace(/\.a$/, 'xa')],
      ['cleanup-orphans', CONFIRM_ABSENT, name],
    ];
    for (const args of lookalikes) await processWithArgs(args);
    expect(listCreationWrapperPids(name)).toEqual([]);

    const wrapper = await processWithArgs(['run', '--rm', '--name', name, '--label', 'nanoclaw-install=x']);
    expect(listCreationWrapperPids(name)).toEqual([wrapper.pid]);

    await stop(wrapper);
    expect(listCreationWrapperPids(name)).toEqual([]);
  });
});

describe('clearCreationConfirmedAbsent with the system pgrep', () => {
  it('refuses while a run wrapper for the name is alive and clears once it has exited', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-wrapper-pgrep-'));
    directories.push(directory);
    const ledgerPath = path.join(directory, 'started-containers.json');
    const name = uniqueName();
    recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, name, 'docker');
    const operations: ContainerOwnershipOperations = {
      runtimeBin: 'docker',
      listRuntimeContainerNames: vi.fn(() => []),
      stopContainer: vi.fn(),
      killRuntimeContainer: vi.fn(),
      deleteRuntimeContainer: vi.fn(),
      forceKillBackingRuntime: vi.fn(() => false),
      listBackingRuntimePids: vi.fn(() => []),
      listCreationWrapperPids,
    };
    const clear = () =>
      clearCreationConfirmedAbsent({ installId: INSTALL_ID, ledgerPath, containerName: name, operations });

    await processWithArgs(['cleanup-orphans', CONFIRM_ABSENT, name]);
    const wrapper = await processWithArgs(['run', '--rm', '--name', name]);
    const refused = clear();
    expect(refused.cleared).toBe(false);
    expect(refused.errors).toEqual([`a run wrapper for ${name} is still running (PID ${wrapper.pid})`]);
    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations).toHaveLength(1);

    await stop(wrapper);
    expect(clear()).toMatchObject({ cleared: true, errors: [] });
    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations).toEqual([]);
  });
});
