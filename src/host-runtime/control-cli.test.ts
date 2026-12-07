import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

let currentDataDir = '';
vi.mock('../shared/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../shared/config.js')>();
  return {
    ...actual,
    get DATA_DIR() {
      return currentDataDir;
    },
  };
});

vi.mock('../core/container/container-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/container/container-runtime.js')>()),
  listRuntimeContainerNamesForInstall: () => [],
  listBackingRuntimePids: () => [],
  listCreationWrapperPids: () => [],
}));

import {
  containerNamePrefix,
  readStartedContainerLedger,
  recordContainerBeforeSpawn,
} from '../core/container/container-ownership.js';
import { acquireHostLock } from '../shared/host-runtime/host-lock.js';
import {
  acquireLifecycleOperation,
  allowHostStart,
  cancelHostStart,
  cleanupHostOrphans,
  inspectHostStatus,
  releaseLifecycleOperation,
  stopHostProcess,
  stopCancelledStartHost,
  waitForHostReady,
} from './control-cli.js';
import { startHostControlServer } from '../shared/host-runtime/host-control.js';
import {
  observeProcessStart,
  type HostProcessIdentity,
  type ProcessStartObservation,
} from '../shared/host-runtime/process-identity.js';
import { publishHostReady } from '../shared/host-runtime/ready-file.js';

const INSTALL_ID = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';
const OTHER_INSTALL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const roots: string[] = [];
const children: ChildProcess[] = [];

function projectRoot(): string {
  const root = fs.mkdtempSync('/tmp/ncc-');
  roots.push(root);
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'install-id'), INSTALL_ID, { mode: 0o600 });
  currentDataDir = path.join(root, 'data');
  return root;
}

async function childIdentity(_root: string, _mode: 'exit' | 'hang' = 'exit'): Promise<HostProcessIdentity> {
  const child = spawn(process.execPath, ['-e', `process.stdout.write('ready\\n');setInterval(()=>{},1000)`], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  children.push(child);
  if (!child.pid) throw new Error('test child did not receive a PID');
  await new Promise<void>((resolve, reject) => {
    child.stdout?.once('data', () => resolve());
    child.once('error', reject);
    child.once('close', (code, signal) => reject(new Error(`test child closed before ready: ${code}/${signal}`)));
  });
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const observed = observeProcessStart(child.pid);
    if (observed.status === 'running') {
      const identity: HostProcessIdentity = {
        formatVersion: 2,
        installId: INSTALL_ID,
        pid: child.pid,
        pidStartedAt: observed.pidStartedAt,
        startNonce: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      };
      return identity;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('could not observe test child');
}

async function deadIdentity(root: string): Promise<HostProcessIdentity> {
  const identity = await childIdentity(root, 'hang');
  const child = children.find((candidate) => candidate.pid === identity.pid)!;
  child.kill('SIGKILL');
  await new Promise<void>((resolve) => child.once('close', () => resolve()));
  return identity;
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.pid && observeProcessStart(child.pid).status === 'running') child.kill('SIGKILL');
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => child.once('close', () => resolve()));
    }
  }
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('compiled host control contract', () => {
  it('serializes repository lifecycle transactions and releases only the owning shell identity', async () => {
    const root = projectRoot();
    const shell = await childIdentity(root, 'hang');
    const acquired = acquireLifecycleOperation(root, shell.pid, 'start');
    const token = String(acquired.body.state);

    expect(() => acquireLifecycleOperation(root, process.pid, 'stop')).toThrow(`already running as PID ${shell.pid}`);
    expect(() => releaseLifecycleOperation(root, shell.pid, OTHER_INSTALL_ID)).toThrow(
      'another repository transaction',
    );
    expect(releaseLifecycleOperation(root, shell.pid, token)).toMatchObject({
      exitCode: 0,
      body: { state: 'released' },
    });
    expect(releaseLifecycleOperation(root, shell.pid, token)).toMatchObject({
      exitCode: 0,
      body: { state: 'already-released' },
    });
  });

  it('reclaims a lifecycle transaction only after its exact owner process exits', async () => {
    const root = projectRoot();
    const shell = await childIdentity(root, 'hang');
    acquireLifecycleOperation(root, shell.pid, 'start');
    const child = children.find((candidate) => candidate.pid === shell.pid)!;
    child.kill('SIGKILL');
    await new Promise<void>((resolve) => child.once('close', () => resolve()));

    const replacement = acquireLifecycleOperation(root, process.pid, 'stop');
    expect(replacement).toMatchObject({ exitCode: 0, body: { operation: 'stop', ownerPid: process.pid } });
    expect(releaseLifecycleOperation(root, process.pid, String(replacement.body.state))).toMatchObject({
      exitCode: 0,
      body: { state: 'released' },
    });
  });

  it('reports stopped only from an absent process-owned lock, not from ports', () => {
    const result = inspectHostStatus(projectRoot());
    expect(result).toMatchObject({ exitCode: 10, body: { ok: true, state: 'stopped' } });
  });

  it('requires lock, ready and OS process identity to agree', async () => {
    const root = projectRoot();
    const identity = await childIdentity(root);
    acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), identity);

    expect(inspectHostStatus(root)).toMatchObject({ exitCode: 11, body: { state: 'starting' } });
    publishHostReady(path.join(root, 'data', 'host-ready.json'), identity, { runtimeBoardEnabled: false });

    expect(inspectHostStatus(root)).toMatchObject({ exitCode: 0, body: { state: 'ready' } });
    await expect(
      waitForHostReady(root, { timeoutSeconds: 0, expectedPid: identity.pid, expectedInstallId: INSTALL_ID }),
    ).resolves.toMatchObject({
      exitCode: 0,
      body: { state: 'ready' },
    });
  });

  it('rejects a live ready record with a different start nonce immediately', async () => {
    const root = projectRoot();
    const identity = await childIdentity(root);
    acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), identity);
    publishHostReady(
      path.join(root, 'data', 'host-ready.json'),
      { ...identity, startNonce: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
      { runtimeBoardEnabled: false },
    );

    expect(inspectHostStatus(root)).toMatchObject({
      exitCode: 4,
      body: { state: 'conflicting-live-ready', owner: identity },
    });
    await expect(
      waitForHostReady(root, { timeoutSeconds: 0, expectedPid: identity.pid, expectedInstallId: INSTALL_ID }),
    ).resolves.toMatchObject({
      exitCode: 4,
      body: { state: 'conflicting-live-ready', owner: identity },
    });
  });

  it('rejects a ready wait when the bound installation id changes', async () => {
    const root = projectRoot();
    const identity = await childIdentity(root);
    acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), identity);
    publishHostReady(path.join(root, 'data', 'host-ready.json'), identity, { runtimeBoardEnabled: false });
    fs.writeFileSync(path.join(root, 'data', 'install-id'), `${OTHER_INSTALL_ID}\n`);

    await expect(
      waitForHostReady(root, { timeoutSeconds: 0, expectedPid: identity.pid, expectedInstallId: INSTALL_ID }),
    ).resolves.toMatchObject({ exitCode: 3, body: { state: 'install-id-changed' } });
  });

  it('requires ready expectations to bind install id and PID together', async () => {
    const root = projectRoot();
    await expect(waitForHostReady(root, { timeoutSeconds: 0, expectedPid: process.pid })).rejects.toThrow(
      'must be provided together',
    );
  });

  it('fails fast when the expected Host exits before publishing its lock', async () => {
    const root = projectRoot();
    const identity = await childIdentity(root, 'hang');
    const child = children.find((candidate) => candidate.pid === identity.pid)!;
    child.kill('SIGKILL');
    await new Promise<void>((resolve) => child.once('close', () => resolve()));

    const startedAt = Date.now();
    await expect(
      waitForHostReady(root, { timeoutSeconds: 5, expectedPid: identity.pid, expectedInstallId: INSTALL_ID }),
    ).resolves.toMatchObject({
      exitCode: 10,
      body: { state: 'host-exited-before-lock', expectedPid: identity.pid },
    });
    expect(Date.now() - startedAt).toBeLessThan(1_500);
  });

  it('continues waiting while the expected Host is alive but has not published its lock', async () => {
    const root = projectRoot();
    const identity = await childIdentity(root, 'hang');

    await expect(
      waitForHostReady(root, { timeoutSeconds: 0, expectedPid: identity.pid, expectedInstallId: INSTALL_ID }),
    ).resolves.toMatchObject({
      exitCode: 5,
      body: { state: 'timeout', lastState: 'lock-not-published' },
    });
  });

  it('keeps waiting while a dead predecessor still owns the lock the expected Host has not claimed', async () => {
    const root = projectRoot();
    const predecessor = await deadIdentity(root);
    acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), predecessor);
    const starting = await childIdentity(root, 'hang');

    await expect(
      waitForHostReady(root, { timeoutSeconds: 0, expectedPid: starting.pid, expectedInstallId: INSTALL_ID }),
    ).resolves.toMatchObject({
      exitCode: 5,
      body: { state: 'timeout', lastState: 'lock-not-published' },
    });
  });

  it('observes the expected Host taking the lock over from a dead predecessor', async () => {
    const root = projectRoot();
    const lockDir = path.join(root, 'data', 'host-runtime.lock');
    const predecessor = await deadIdentity(root);
    acquireHostLock(lockDir, predecessor);
    const identity = await childIdentity(root, 'hang');

    const waiting = waitForHostReady(root, {
      timeoutSeconds: 5,
      expectedPid: identity.pid,
      expectedInstallId: INSTALL_ID,
    });
    setTimeout(() => {
      acquireHostLock(lockDir, identity);
      publishHostReady(path.join(root, 'data', 'host-ready.json'), identity, { runtimeBoardEnabled: false });
    }, 150);

    await expect(waiting).resolves.toMatchObject({ exitCode: 0, body: { state: 'ready', owner: identity } });
  });

  it('still refuses a ready wait when a live Host at another PID owns the lock', async () => {
    const root = projectRoot();
    const other = await childIdentity(root, 'hang');
    acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), other);
    const starting = await childIdentity(root, 'hang');

    await expect(
      waitForHostReady(root, { timeoutSeconds: 0, expectedPid: starting.pid, expectedInstallId: INSTALL_ID }),
    ).resolves.toMatchObject({
      exitCode: 4,
      body: { state: 'unexpected-pid', expectedPid: starting.pid, owner: other },
    });
  });

  it('returns immediately when an unbound wait has no owner to follow', async () => {
    const root = projectRoot();
    const startedAt = Date.now();

    await expect(waitForHostReady(root, { timeoutSeconds: 2 })).resolves.toMatchObject({
      exitCode: 10,
      body: { state: 'no-host' },
    });
    expect(Date.now() - startedAt).toBeLessThan(1_500);
  });

  it('latches the complete owner and fails fast when its lock disappears', async () => {
    const root = projectRoot();
    const identity = await childIdentity(root, 'hang');
    const child = children.find((candidate) => candidate.pid === identity.pid)!;
    const lock = acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), identity);
    const startedAt = Date.now();
    const waiting = waitForHostReady(root, { timeoutSeconds: 2 });
    setTimeout(() => child.kill('SIGKILL'), 100);
    await once(child, 'exit');
    expect(lock.release()).toBe(true);

    await expect(waiting).resolves.toMatchObject({
      exitCode: 10,
      body: { state: 'host-exited-after-lock', owner: identity },
    });
    expect(Date.now() - startedAt).toBeLessThan(1_500);
  });

  it('fails closed when the latched owner stays live after losing its lock', async () => {
    const root = projectRoot();
    const identity = await childIdentity(root, 'hang');
    const lock = acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), identity);
    const waiting = waitForHostReady(root, { timeoutSeconds: 2 });
    setTimeout(() => lock.release(), 100);

    await expect(waiting).resolves.toMatchObject({
      exitCode: 4,
      body: { state: 'owner-lock-lost', owner: identity },
    });
  });

  it('rejects a replacement lock owner after latching the original identity', async () => {
    const root = projectRoot();
    const original = await childIdentity(root, 'hang');
    const replacementProcess = await childIdentity(root, 'hang');
    const replacement = { ...replacementProcess, startNonce: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };
    const originalLock = acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), original);
    const waiting = waitForHostReady(root, { timeoutSeconds: 2 });
    setTimeout(() => {
      originalLock.release();
      acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), replacement);
    }, 100);

    await expect(waiting).resolves.toMatchObject({
      exitCode: 4,
      body: { state: 'owner-changed', expectedOwner: original, owner: replacement },
    });
  });

  it('returns recovery-required immediately when checkout cancellation is active', async () => {
    const root = projectRoot();
    const identity = await childIdentity(root, 'hang');
    cancelHostStart(root, INSTALL_ID);
    const startedAt = Date.now();

    await expect(
      waitForHostReady(root, { timeoutSeconds: 2, expectedPid: identity.pid, expectedInstallId: INSTALL_ID }),
    ).resolves.toMatchObject({
      exitCode: 12,
      body: { state: 'recovery-required' },
    });
    expect(Date.now() - startedAt).toBeLessThan(1_500);
    expect(inspectHostStatus(root)).toMatchObject({ exitCode: 12, body: { state: 'recovery-required' } });
  });

  it('rejects a different live ready identity instead of waiting behind its owner', async () => {
    const root = projectRoot();
    const owner = await childIdentity(root, 'hang');
    const contenderProcess = await childIdentity(root, 'hang');
    const contender = { ...contenderProcess, startNonce: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };
    acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), owner);
    publishHostReady(path.join(root, 'data', 'host-ready.json'), contender, { runtimeBoardEnabled: false });

    await expect(
      waitForHostReady(root, { timeoutSeconds: 2, expectedPid: owner.pid, expectedInstallId: INSTALL_ID }),
    ).resolves.toMatchObject({
      exitCode: 4,
      body: { state: 'conflicting-live-ready', owner, ready: contender },
    });
    expect(inspectHostStatus(root)).toMatchObject({
      exitCode: 4,
      body: { state: 'conflicting-live-ready', owner, ready: contender },
    });
  });

  it('fails fast when the expected PID is reused before lock publication', async () => {
    const root = projectRoot();
    const observations: ProcessStartObservation[] = [
      { status: 'running', pidStartedAt: '2026-08-11T13:00:00.000Z' },
      { status: 'running', pidStartedAt: '2026-08-11T13:00:01.000Z' },
    ];
    const waitWithDependencies = waitForHostReady as unknown as (
      projectRoot: string,
      options: { timeoutSeconds: number; expectedPid: number; expectedInstallId: string },
      dependencies: { observeProcessStart: (pid: number) => ProcessStartObservation },
    ) => ReturnType<typeof waitForHostReady>;

    await expect(
      waitWithDependencies(
        root,
        { timeoutSeconds: 2, expectedPid: 424_242, expectedInstallId: INSTALL_ID },
        { observeProcessStart: () => observations.shift() ?? { status: 'missing' } },
      ),
    ).resolves.toMatchObject({
      exitCode: 10,
      body: {
        state: 'expected-pid-reused',
        expectedPid: 424_242,
        expectedPidStartedAt: '2026-08-11T13:00:00.000Z',
        actualPidStartedAt: '2026-08-11T13:00:01.000Z',
      },
    });
  });

  it('does not revive an expected PID that was already absent when waiting began', async () => {
    const root = projectRoot();
    const identity = await childIdentity(root, 'hang');
    acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), identity);
    const waitWithDependencies = waitForHostReady as unknown as (
      projectRoot: string,
      options: { timeoutSeconds: number; expectedPid: number; expectedInstallId: string },
      dependencies: { observeProcessStart: (pid: number) => ProcessStartObservation },
    ) => ReturnType<typeof waitForHostReady>;

    await expect(
      waitWithDependencies(
        root,
        { timeoutSeconds: 2, expectedPid: identity.pid, expectedInstallId: INSTALL_ID },
        { observeProcessStart: () => ({ status: 'missing' }) },
      ),
    ).resolves.toMatchObject({
      exitCode: 10,
      body: { state: 'host-exited-before-lock', expectedPid: identity.pid },
    });
  });

  it('exposes idempotent cancellation markers to the start transaction', () => {
    const root = projectRoot();
    expect(cancelHostStart(root, INSTALL_ID)).toMatchObject({ exitCode: 0, body: { command: 'cancel-start' } });
    expect(cancelHostStart(root, INSTALL_ID)).toMatchObject({ exitCode: 0 });
    expect(allowHostStart(root, INSTALL_ID)).toMatchObject({ exitCode: 0, body: { command: 'allow-start' } });
  });

  it('repairs a damaged cancellation marker under an explicit install id before strict cleanup', () => {
    const root = projectRoot();
    const marker = path.join(root, 'data', 'host-start-cancelled', 'active');
    fs.mkdirSync(path.dirname(marker), { mode: 0o700 });
    fs.writeFileSync(marker, 'damaged', { mode: 0o600 });

    expect(cancelHostStart(root, INSTALL_ID)).toMatchObject({ exitCode: 0, body: { installId: INSTALL_ID } });
    expect(fs.readFileSync(marker, 'utf8')).toBe(`${INSTALL_ID}\n`);
    expect(allowHostStart(root, INSTALL_ID)).toMatchObject({ exitCode: 0 });
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('authenticated-stops replacement B under failed attempt A checkout cancellation', async () => {
    const root = projectRoot();
    cancelHostStart(root, INSTALL_ID);
    const processIdentity = await childIdentity(root);
    const replacement = { ...processIdentity, installId: OTHER_INSTALL_ID };
    acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), replacement);
    const child = children.find((candidate) => candidate.pid === replacement.pid)!;
    const control = await startHostControlServer(
      path.join(root, 'data', 'host-runtime.lock', 'control.sock'),
      replacement,
      () => {
        child.kill('SIGTERM');
      },
    );

    const result = await stopCancelledStartHost(root, INSTALL_ID, 2);
    expect(result, JSON.stringify(result, null, 2)).toMatchObject({
      exitCode: 0,
      body: { state: 'stopped', requestSent: true },
    });
    await control.close();
  });

  it('asks the nonce-owning Host to stop itself without sending an OS signal', async () => {
    const root = projectRoot();
    const identity = await childIdentity(root);
    acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), identity);
    const child = children.find((candidate) => candidate.pid === identity.pid)!;
    const control = await startHostControlServer(
      path.join(root, 'data', 'host-runtime.lock', 'control.sock'),
      identity,
      () => {
        child.kill('SIGTERM');
      },
    );

    await expect(stopHostProcess(root, { graceSeconds: 2 })).resolves.toMatchObject({
      exitCode: 0,
      body: { state: 'stopped', requestSent: true },
    });
    await control.close();
  });

  it('stops the exact original Host after the mutable install-id file changes', async () => {
    const root = projectRoot();
    const identity = await childIdentity(root);
    acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), identity);
    const child = children.find((candidate) => candidate.pid === identity.pid)!;
    const control = await startHostControlServer(
      path.join(root, 'data', 'host-runtime.lock', 'control.sock'),
      identity,
      () => {
        child.kill('SIGTERM');
      },
    );
    fs.writeFileSync(path.join(root, 'data', 'install-id'), `${OTHER_INSTALL_ID}\n`);

    await expect(
      stopHostProcess(root, {
        graceSeconds: 2,
        expectedPid: identity.pid,
        expectedInstallId: INSTALL_ID,
      }),
    ).resolves.toMatchObject({ exitCode: 0, body: { state: 'stopped', requestSent: true } });
    await control.close();
  });

  it('stops the current original-id owner without pinning a replaced manager PID', async () => {
    const root = projectRoot();
    const replacement = await childIdentity(root);
    acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), replacement);
    const child = children.find((candidate) => candidate.pid === replacement.pid)!;
    const control = await startHostControlServer(
      path.join(root, 'data', 'host-runtime.lock', 'control.sock'),
      replacement,
      () => {
        child.kill('SIGTERM');
      },
    );

    await expect(stopHostProcess(root, { graceSeconds: 2, expectedInstallId: INSTALL_ID })).resolves.toMatchObject({
      exitCode: 0,
      body: { state: 'stopped', requestSent: true },
    });
    await control.close();
  });

  it('refuses an exact shutdown when either original PID or install id differs', async () => {
    const root = projectRoot();
    const identity = await childIdentity(root, 'hang');
    acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), identity);
    let shutdownRequests = 0;
    const control = await startHostControlServer(
      path.join(root, 'data', 'host-runtime.lock', 'control.sock'),
      identity,
      () => {
        shutdownRequests += 1;
      },
    );

    await expect(
      stopHostProcess(root, {
        graceSeconds: 0.1,
        expectedPid: identity.pid + 1,
        expectedInstallId: INSTALL_ID,
      }),
    ).resolves.toMatchObject({ exitCode: 4, body: { state: 'unexpected-pid' } });
    await expect(
      stopHostProcess(root, {
        graceSeconds: 0.1,
        expectedPid: identity.pid,
        expectedInstallId: OTHER_INSTALL_ID,
      }),
    ).resolves.toMatchObject({ exitCode: 4, body: { state: 'identity-conflict' } });
    expect(shutdownRequests).toBe(0);
    expect(observeProcessStart(identity.pid).status).toBe('running');
    await control.close();
  });

  it('reports already-stopped when a dead predecessor at another PID still owns the lock', async () => {
    const root = projectRoot();
    const predecessor = await deadIdentity(root);
    acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), predecessor);
    const attempt = await childIdentity(root, 'hang');

    await expect(
      stopHostProcess(root, { graceSeconds: 0.1, expectedPid: attempt.pid, expectedInstallId: INSTALL_ID }),
    ).resolves.toMatchObject({
      exitCode: 0,
      body: { state: 'already-stopped', signalSent: false, staleOwner: predecessor },
    });
    expect(observeProcessStart(attempt.pid).status).toBe('running');
  });

  it('times out without signalling when the authenticated Host does not exit', async () => {
    const root = projectRoot();
    const identity = await childIdentity(root, 'hang');
    acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), identity);
    const control = await startHostControlServer(
      path.join(root, 'data', 'host-runtime.lock', 'control.sock'),
      identity,
      () => undefined,
    );

    await expect(stopHostProcess(root, { graceSeconds: 0.1 })).resolves.toMatchObject({
      exitCode: 5,
      body: { state: 'shutdown-timeout', requestSent: true },
    });
    expect(observeProcessStart(identity.pid).status).toBe('running');
    await control.close();
  });

  it('does not signal a reused PID recorded with the wrong OS start time', async () => {
    const root = projectRoot();
    const identity = await childIdentity(root);
    acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), {
      ...identity,
      pidStartedAt: '2026-08-07T03:06:34.000Z',
    });

    await expect(stopHostProcess(root, { graceSeconds: 0.1 })).resolves.toMatchObject({
      exitCode: 0,
      body: { state: 'already-stopped', signalSent: false },
    });
    expect(observeProcessStart(identity.pid).status).toBe('running');
  });

  it('refuses a shutdown request when the lock nonce no longer matches the live Host', async () => {
    const root = projectRoot();
    const identity = await childIdentity(root, 'hang');
    const lockDir = path.join(root, 'data', 'host-runtime.lock');
    acquireHostLock(lockDir, identity);
    const control = await startHostControlServer(path.join(lockDir, 'control.sock'), identity, () => undefined);

    fs.writeFileSync(
      path.join(lockDir, 'owner.json'),
      `${JSON.stringify({ ...identity, startNonce: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' })}\n`,
    );

    await expect(stopHostProcess(root, { graceSeconds: 0.2 })).resolves.toMatchObject({
      exitCode: 4,
      body: { state: 'control-request-failed' },
    });
    expect(observeProcessStart(identity.pid).status).toBe('running');
    await control.close();
  });

  it('clears a named record left by a killed Host and queues a runtime event for it', async () => {
    const root = projectRoot();
    const ledgerPath = path.join(root, 'data', 'started-containers.json');
    const name = `${containerNamePrefix(INSTALL_ID)}killed`;
    recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, name);

    await expect(cleanupHostOrphans(root)).resolves.toMatchObject({ exitCode: 6, body: { ok: false } });
    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations).toHaveLength(1);

    const cleared = await cleanupHostOrphans(root, undefined, name);
    expect(cleared).toMatchObject({
      exitCode: 0,
      body: { ok: true, confirmAbsent: { cleared: true, containerName: name } },
    });
    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations).toEqual([]);
    const pendingDir = path.join(root, 'data', 'runtime-events-pending');
    const [file] = fs.readdirSync(pendingDir);
    const row = JSON.parse(fs.readFileSync(path.join(pendingDir, file!), 'utf8'));
    expect(row).toMatchObject({ kind: 'container.creation-record-cleared', severity: 'info' });
    expect(JSON.parse(row.detail_json)).toMatchObject({ containerName: name, state: 'reserved' });

    await expect(cleanupHostOrphans(root, undefined, name)).resolves.toMatchObject({
      exitCode: 6,
      body: { ok: false, confirmAbsent: { cleared: false } },
    });
  });

  it('refuses orphan cleanup while a live Host owns the installation lock', async () => {
    const root = projectRoot();
    const identity = await childIdentity(root);
    acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), identity);

    await expect(cleanupHostOrphans(root)).rejects.toThrow(`already running as PID ${identity.pid}`);
  });
});
