import { spawn, spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { acquireHostLock } from './host-lock.js';
import { acquireHostMaintenanceLease } from './maintenance-lock.js';
import { createHostProcessIdentity, observeProcessStart, type HostProcessIdentity } from './process-identity.js';
import { publishHostReady } from './ready-file.js';

const INSTALL_ID = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';
const roots: string[] = [];

function projectRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-maintenance-lock-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'data'));
  fs.writeFileSync(path.join(root, 'data', 'install-id'), INSTALL_ID);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('Host maintenance lease', () => {
  it('holds the same lock that blocks Host startup and can recheck ownership', () => {
    const root = projectRoot();
    const lease = acquireHostMaintenanceLease(root);
    expect(() => lease.assertOwned()).not.toThrow();
    expect(() =>
      acquireHostLock(path.join(root, 'data', 'host-runtime.lock'), createHostProcessIdentity(INSTALL_ID)),
    ).toThrow('already running');
    expect(lease.release()).toBe(true);
  });

  it('removes a dead ready record only after acquiring the lock', () => {
    const root = projectRoot();
    const stale: HostProcessIdentity = {
      formatVersion: 2,
      installId: INSTALL_ID,
      pid: 2_147_483_000,
      pidStartedAt: '2026-08-07T00:00:00.000Z',
      startNonce: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    };
    publishHostReady(path.join(root, 'data', 'host-ready.json'), stale, { runtimeBoardEnabled: false });

    const lease = acquireHostMaintenanceLease(root);
    expect(fs.existsSync(path.join(root, 'data', 'host-ready.json'))).toBe(false);
    expect(lease.release()).toBe(true);
  });

  it('rejects a live ready identity even if its lock was externally removed', () => {
    const root = projectRoot();
    const observed = observeProcessStart(process.pid);
    if (observed.status !== 'running') throw new Error('test process identity unavailable');
    publishHostReady(
      path.join(root, 'data', 'host-ready.json'),
      {
        formatVersion: 2,
        installId: INSTALL_ID,
        pid: process.pid,
        pidStartedAt: observed.pidStartedAt,
        startNonce: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      },
      { runtimeBoardEnabled: false },
    );

    expect(() => acquireHostMaintenanceLease(root)).toThrow('still identifies a live process');
    expect(fs.existsSync(path.join(root, 'data', 'host-runtime.lock'))).toBe(false);
  });

  it('fails a later check if another writer changes the owner record', () => {
    const root = projectRoot();
    const lease = acquireHostMaintenanceLease(root);
    fs.writeFileSync(
      path.join(root, 'data', 'host-runtime.lock', 'owner.json'),
      `${JSON.stringify({ ...lease.identity, startNonce: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' })}\n`,
    );

    expect(() => lease.assertOwned()).toThrow('ownership changed');
    expect(lease.release()).toBe(false);
  });

  it('can pin lock liveness to a separate installer process', async () => {
    const root = projectRoot();
    const installer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      stdio: 'ignore',
    });
    if (!installer.pid) throw new Error('installer test process did not start');
    try {
      const lease = acquireHostMaintenanceLease(root, { ownerPid: installer.pid });
      expect(lease.identity.pid).toBe(installer.pid);
      expect(() => lease.assertOwned()).not.toThrow();

      installer.kill('SIGKILL');
      await new Promise<void>((resolve) => installer.once('exit', () => resolve()));
      expect(() => lease.assertOwned()).toThrow('no longer current');
      expect(lease.release()).toBe(true);
    } finally {
      if (installer.exitCode === null && installer.signalCode === null) installer.kill('SIGKILL');
    }
  });

  it('rejects a forged owner record and private process group without the launcher capability', () => {
    const root = projectRoot();
    const identityUrl = pathToFileURL(path.join(process.cwd(), 'src/shared/host-runtime/process-identity.ts')).href;
    const leaseUrl = pathToFileURL(path.join(process.cwd(), 'src/shared/host-runtime/maintenance-lock.ts')).href;
    const forgedToken = 'd'.repeat(64);
    const source = `
      const fs = await import('node:fs');
      const path = await import('node:path');
      const identityModule = await import(process.argv[2]);
      const leaseModule = await import(process.argv[3]);
      const root = process.argv[1];
      const base = identityModule.createHostProcessIdentity(${JSON.stringify(INSTALL_ID)});
      const group = identityModule.observeProcessGroupId(process.pid);
      if (group.status !== 'running' || group.processGroupId !== process.pid) process.exit(7);
      const identity = {
        ...base,
        maintenanceProcessGroupId: process.pid,
        maintenanceBaselinePids: [process.pid],
        maintenanceProjectRoot: root,
        maintenanceBaselineProjectPids: [process.pid],
        maintenanceCapabilitySha256: identityModule.hashMaintenanceCapability(${JSON.stringify(forgedToken)}),
        maintenanceBaselineCapabilityPids: [process.pid],
      };
      const lockDir = path.join(root, 'data', 'host-runtime.lock');
      fs.mkdirSync(lockDir);
      fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify(identity) + '\\n');
      delete process.env[identityModule.MAINTENANCE_CAPABILITY_ENV];
      try {
        leaseModule.assertRunningUnderHostMaintenanceLease(root);
        process.exit(9);
      } catch (error) {
        process.stdout.write(error instanceof Error ? error.message : String(error));
      }
    `;
    const options: SpawnSyncOptionsWithStringEncoding & { detached: boolean } = {
      cwd: process.cwd(),
      detached: true,
      encoding: 'utf8',
      env: { ...process.env, NANOCLAW_MAINTENANCE_CAPABILITY: 'd'.repeat(64) },
    };
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', source, root, identityUrl, leaseUrl],
      options,
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('capability');
    expect(result.stdout).not.toContain(forgedToken);
  });

  it('does not let a caller turn an arbitrary matching token into a protected lease', () => {
    const root = projectRoot();
    const leaseUrl = pathToFileURL(path.join(process.cwd(), 'src/shared/host-runtime/maintenance-lock.ts')).href;
    const identityUrl = pathToFileURL(path.join(process.cwd(), 'src/shared/host-runtime/process-identity.ts')).href;
    const source = `
      const leaseModule = await import(process.argv[2]);
      const identityModule = await import(process.argv[3]);
      process.env[identityModule.MAINTENANCE_CAPABILITY_ENV] = 'd'.repeat(64);
      try {
        const lease = leaseModule.acquireHostMaintenanceLease(process.argv[1], { protectProcessGroup: true });
        leaseModule.assertRunningUnderHostMaintenanceLease(process.argv[1]);
        lease.release();
        process.exit(9);
      } catch (error) {
        process.stdout.write(error instanceof Error ? error.message : String(error));
      }
    `;
    const options: SpawnSyncOptionsWithStringEncoding & { detached: boolean } = {
      cwd: process.cwd(),
      detached: true,
      encoding: 'utf8',
      env: { ...process.env, NANOCLAW_MAINTENANCE_CAPABILITY: 'd'.repeat(64) },
    };
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', source, root, leaseUrl, identityUrl],
      options,
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/protected maintenance|not a protected maintenance lease|capability/i);
  });
});
