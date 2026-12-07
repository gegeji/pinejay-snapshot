import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createHostProcessIdentity,
  hashMaintenanceCapability,
  isHostProcessIdentity,
  linuxProcessesWithCapability,
  MaintenanceDescendantTracker,
  matchProcessIdentity,
  observeProcessesUnderRoot,
  observeProcessesWithMaintenanceCapability,
  observeProcessGroup,
  observeProcessGroupExcept,
  observeProcessGroupId,
  observeProcessStart,
  parsePsLstart,
  type HostProcessIdentity,
} from './process-identity.js';

const INSTALL_ID = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';
const NONCE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const START = '2026-08-07T03:06:34.000Z';
const CAPABILITY_SHA256 = hashMaintenanceCapability('a'.repeat(64));

function identity(overrides: Partial<HostProcessIdentity> = {}): HostProcessIdentity {
  return {
    formatVersion: 2,
    installId: INSTALL_ID,
    pid: 321,
    pidStartedAt: START,
    startNonce: NONCE,
    ...overrides,
  };
}

describe('process identity', () => {
  it('excludes only processes proven older than the capability worker before reading their environment', () => {
    const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maintenance-proc-'));
    try {
      fs.mkdirSync(path.join(procRoot, '321'));
      fs.writeFileSync(path.join(procRoot, '321', 'stat'), '321 (same-user-helper) S');
      fs.mkdirSync(path.join(procRoot, '321', 'environ'));
      const runPs = () => ({ status: 0, stdout: 'Fri Aug  7 03:06:33 2026', stderr: '' });
      expect(linuxProcessesWithCapability(CAPABILITY_SHA256, START, { procRoot, runPs })).toEqual([]);
      expect(() => linuxProcessesWithCapability(CAPABILITY_SHA256, undefined, { procRoot, runPs })).toThrow(
        'Cannot inspect same-user process 321',
      );
    } finally {
      fs.rmSync(procRoot, { recursive: true, force: true });
    }
  });
  it.each(['Fri Aug  7 03:06:34 2026', 'Fri Aug  7 03:06:35 2026', 'unknown'])(
    'refuses an unreadable environment when its start time is %s',
    (start) => {
      const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maintenance-proc-'));
      try {
        fs.mkdirSync(path.join(procRoot, '321'));
        fs.writeFileSync(path.join(procRoot, '321', 'stat'), '321 (same-user-helper) S');
        fs.mkdirSync(path.join(procRoot, '321', 'environ'));
        const runPs = () => ({ status: 0, stdout: start, stderr: '' });
        expect(() => linuxProcessesWithCapability(CAPABILITY_SHA256, START, { procRoot, runPs })).toThrow(
          'Cannot inspect same-user process 321',
        );
      } finally {
        fs.rmSync(procRoot, { recursive: true, force: true });
      }
    },
  );
  it('skips a process that stops being ours while its environment is read, and refuses one that stays ours', () => {
    const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maintenance-proc-'));
    try {
      fs.mkdirSync(path.join(procRoot, '323'));
      fs.writeFileSync(path.join(procRoot, '323', 'stat'), '323 (sudo) S');
      fs.mkdirSync(path.join(procRoot, '323', 'environ'));
      const uid = process.getuid!();
      let looks = 0;
      const changingOwner = () => (++looks === 1 ? uid : uid + 1);
      expect(
        linuxProcessesWithCapability(CAPABILITY_SHA256, undefined, { procRoot, procOwner: changingOwner }),
      ).toEqual([]);
      expect(looks).toBe(2);
      const gone = (dir: string) => {
        if (looks++ >= 2) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
        return fs.statSync(dir).uid;
      };
      looks = 1;
      expect(linuxProcessesWithCapability(CAPABILITY_SHA256, undefined, { procRoot, procOwner: gone })).toEqual([]);
      expect(() =>
        linuxProcessesWithCapability(CAPABILITY_SHA256, undefined, { procRoot, procOwner: () => uid }),
      ).toThrow('Cannot inspect same-user process 323');
    } finally {
      fs.rmSync(procRoot, { recursive: true, force: true });
    }
  });
  it.each(['gone', 'zombie', 'readable', 'denied'] as const)(
    'rechecks a denied environment when the process becomes %s',
    (outcome) => {
      const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maintenance-proc-'));
      const dir = path.join(procRoot, '321');
      fs.mkdirSync(dir);
      const stat = path.join(dir, 'stat');
      const environ = path.join(dir, 'environ');
      fs.writeFileSync(stat, '321 (worker) S');
      fs.writeFileSync(environ, `NANOCLAW_MAINTENANCE_CAPABILITY=${'a'.repeat(64)}\0`);
      const read = fs.readFileSync;
      let attempts = 0;
      const spy = vi.spyOn(fs, 'readFileSync').mockImplementation((file, options) => {
        if (file === environ) {
          attempts++;
          if (attempts === 1 || outcome === 'denied' || outcome === 'zombie') {
            if (outcome === 'zombie') fs.writeFileSync(stat, '321 (worker) Z');
            throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
          }
          if (outcome === 'gone') fs.rmSync(dir, { recursive: true });
        }
        return read(file, options);
      });
      try {
        const scan = () => linuxProcessesWithCapability(CAPABILITY_SHA256, undefined, { procRoot });
        if (outcome === 'denied') expect(scan).toThrow('Cannot inspect same-user process 321');
        else expect(scan()).toEqual(outcome === 'readable' ? [321] : []);
      } finally {
        spy.mockRestore();
        fs.rmSync(procRoot, { recursive: true, force: true });
      }
    },
  );

  it('still tracks a newer same-user process carrying the maintenance capability', () => {
    const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maintenance-proc-'));
    try {
      fs.mkdirSync(path.join(procRoot, '322'));
      fs.writeFileSync(path.join(procRoot, '322', 'stat'), '322 (detached-writer) S');
      fs.writeFileSync(path.join(procRoot, '322', 'environ'), `NANOCLAW_MAINTENANCE_CAPABILITY=${'a'.repeat(64)}\0`);
      const runPs = () => ({ status: 0, stdout: 'Fri Aug  7 03:06:35 2026', stderr: '' });
      expect(linuxProcessesWithCapability(CAPABILITY_SHA256, START, { procRoot, runPs })).toEqual([322]);
    } finally {
      fs.rmSync(procRoot, { recursive: true, force: true });
    }
  });
  it('strictly parses C-locale UTC ps lstart output', () => {
    expect(parsePsLstart('Fri Aug  7 03:06:34 2026    \n')).toBe(START);
    expect(parsePsLstart('Thu Aug  7 03:06:34 2026')).toBeNull();
    expect(parsePsLstart('Fri Feb 30 03:06:34 2026')).toBeNull();
    expect(parsePsLstart('Fri 八月 7 03:06:34 2026')).toBeNull();
  });

  it('observes this test process through the operating system', () => {
    const observed = observeProcessStart(process.pid);
    expect(observed.status).toBe('running');
    if (observed.status === 'running') expect(observed.pidStartedAt).toMatch(/\.000Z$/);
  });

  it('distinguishes a missing PID from an unverifiable live PID', () => {
    const failedPs = () => ({ status: 1, stdout: '', stderr: 'no process' });
    const missing = Object.assign(new Error('missing'), { code: 'ESRCH' });
    const forbidden = Object.assign(new Error('forbidden'), { code: 'EPERM' });
    expect(
      observeProcessStart(321, {
        runPs: failedPs,
        signalZero: () => {
          throw missing;
        },
      }),
    ).toEqual({
      status: 'missing',
    });
    expect(
      observeProcessStart(321, {
        runPs: failedPs,
        signalZero: () => {
          throw forbidden;
        },
      }),
    ).toEqual({
      status: 'unknown',
      error: 'no process',
    });
  });

  it('distinguishes the same process from a reused PID', () => {
    const same = { runPs: () => ({ status: 0, stdout: 'Fri Aug  7 03:06:34 2026\n', stderr: '' }) };
    const reused = { runPs: () => ({ status: 0, stdout: 'Fri Aug  7 03:06:35 2026\n', stderr: '' }) };
    expect(matchProcessIdentity(identity(), same)).toEqual({ status: 'running' });
    expect(matchProcessIdentity(identity(), reused)).toEqual({
      status: 'reused',
      actualPidStartedAt: '2026-08-07T03:06:35.000Z',
    });
  });

  it('keeps a maintenance identity live while a non-zombie process remains in its process group', () => {
    const missingOwner = {
      runPs: () => ({ status: 1, stdout: '', stderr: 'missing' }),
      signalZero: () => {
        throw Object.assign(new Error('missing'), { code: 'ESRCH' });
      },
      runProcessGroupMembersPs: () => ({
        status: 0,
        stdout: '  700 321 S+\n  701 322 Z+\n',
        stderr: '',
      }),
    };
    expect(matchProcessIdentity(identity({ maintenanceProcessGroupId: 700 }), missingOwner)).toEqual({
      status: 'running',
    });
    expect(matchProcessIdentity(identity({ maintenanceProcessGroupId: 701 }), missingOwner)).toEqual({
      status: 'missing',
    });
  });

  it('parses process-group identity and fails closed on an unreadable member snapshot', () => {
    expect(
      observeProcessGroupId(321, {
        runProcessGroupIdPs: () => ({ status: 0, stdout: ' 700\n', stderr: '' }),
      }),
    ).toEqual({ status: 'running', processGroupId: 700 });
    expect(
      observeProcessGroup(700, {
        runProcessGroupMembersPs: () => ({ status: 1, stdout: '', stderr: 'denied' }),
      }),
    ).toEqual({ status: 'unknown', error: 'denied' });
  });

  it('proves group quiescence only after every non-supervisor writer is gone', () => {
    const snapshot = {
      runProcessGroupMembersPs: () => ({
        status: 0,
        stdout: ' 700 321 S+\n 700 322 S+\n 700 323 Z+\n',
        stderr: '',
      }),
    };
    expect(observeProcessGroupExcept(700, [321], snapshot)).toEqual({ status: 'running', pids: [322] });
    expect(observeProcessGroupExcept(700, [321, 322], snapshot)).toEqual({ status: 'missing' });
  });

  it('retains an observed descendant by PID+start identity after parentage and PGID change', () => {
    const snapshots = [
      '321 10 700 S Fri Aug  7 03:06:34 2026\n322 321 700 S Fri Aug  7 03:06:35 2026\n',
      '321 10 700 S Fri Aug  7 03:06:34 2026\n322 1 999 S Fri Aug  7 03:06:35 2026\n',
      '322 1 999 S Fri Aug  7 03:06:36 2026\n',
    ];
    const tracker = new MaintenanceDescendantTracker({ pid: 321, pidStartedAt: START });
    const dependencies = {
      runProcessTablePs: () => ({ status: 0, stdout: snapshots.shift() ?? '', stderr: '' }),
    };

    expect(tracker.sample(dependencies)).toEqual([
      { pid: 321, pidStartedAt: START },
      { pid: 322, pidStartedAt: '2026-08-07T03:06:35.000Z' },
    ]);
    expect(tracker.sample(dependencies)).toEqual([
      { pid: 321, pidStartedAt: START },
      { pid: 322, pidStartedAt: '2026-08-07T03:06:35.000Z' },
    ]);
    expect(tracker.sample(dependencies)).toEqual([]);
  });

  it('keeps a detached writer visible by checkout cwd after it leaves the original process group', () => {
    const snapshot = {
      listProcessCwds: () => [
        { pid: 321, cwd: '/repo' },
        { pid: 322, cwd: '/repo/subdir' },
        { pid: 400, cwd: '/other' },
      ],
    };
    expect(observeProcessesUnderRoot('/repo', [321], snapshot)).toEqual({ status: 'running', pids: [322] });
    expect(observeProcessesUnderRoot('/repo', [321, 322], snapshot)).toEqual({ status: 'missing' });
  });

  it('observes inherited capability writers as PIDs without exposing their environment', () => {
    const dependencies = { listProcessesWithCapability: () => [321, 322] };
    expect(observeProcessesWithMaintenanceCapability(CAPABILITY_SHA256, [321], dependencies)).toEqual({
      status: 'running',
      pids: [322],
    });
    expect(observeProcessesWithMaintenanceCapability(CAPABILITY_SHA256, [321, 322], dependencies)).toEqual({
      status: 'missing',
    });
    expect(observeProcessesWithMaintenanceCapability('secret', [], dependencies)).toEqual({
      status: 'unknown',
      error: 'Maintenance capability digest is invalid',
    });
  });

  it('creates and validates one complete version-2 identity', () => {
    const created = createHostProcessIdentity(INSTALL_ID, {
      pid: 321,
      randomUuid: () => NONCE,
      runPs: () => ({ status: 0, stdout: 'Fri Aug  7 03:06:34 2026\n', stderr: '' }),
    });
    expect(created).toEqual(identity());
    expect(isHostProcessIdentity(created)).toBe(true);
    expect(isHostProcessIdentity({ ...created, installId: INSTALL_ID.toUpperCase() })).toBe(false);
    expect(isHostProcessIdentity({ ...created, pidStartedAt: 'not-a-time' })).toBe(false);
    expect(isHostProcessIdentity({ ...created, maintenanceProcessGroupId: 0 })).toBe(false);
    expect(
      isHostProcessIdentity({
        ...created,
        maintenanceProcessGroupId: 321,
        maintenanceBaselinePids: [321, 322],
        maintenanceProjectRoot: '/repo',
        maintenanceBaselineProjectPids: [321, 400],
        maintenanceCapabilitySha256: CAPABILITY_SHA256,
        maintenanceBaselineCapabilityPids: [321],
      }),
    ).toBe(true);
    expect(
      isHostProcessIdentity({
        ...created,
        maintenanceProcessGroupId: 321,
        maintenanceBaselinePids: [322],
        maintenanceProjectRoot: '/repo',
        maintenanceBaselineProjectPids: [321],
      }),
    ).toBe(false);
    expect(
      isHostProcessIdentity({
        ...created,
        maintenanceProcessGroupId: 321,
        maintenanceBaselinePids: [321],
      }),
    ).toBe(false);
  });
});

describe('matchProcessIdentity for a maintenance lease', () => {
  const lease = () =>
    identity({
      maintenanceProcessGroupId: 700,
      maintenanceBaselinePids: [321],
      maintenanceProjectRoot: '/repo',
      maintenanceBaselineProjectPids: [321],
      maintenanceCapabilitySha256: CAPABILITY_SHA256,
      maintenanceBaselineCapabilityPids: [321],
    });

  const deadOwner = {
    runPs: () => ({ status: 1, stdout: '', stderr: 'missing' }),
    signalZero: () => {
      throw Object.assign(new Error('missing'), { code: 'ESRCH' });
    },
  };

  it('reports missing when the owner and its process group are both gone', () => {
    const match = matchProcessIdentity(lease(), {
      ...deadOwner,
      runProcessGroupMembersPs: () => ({ status: 0, stdout: '', stderr: '' }),
      listProcessCwds: () => [
        { pid: 53567, cwd: '/repo' },
        { pid: 53744, cwd: '/repo/src' },
      ],
      listProcessesWithCapability: () => [],
    });

    expect(match).toEqual({ status: 'missing' });
  });

  it('still reports running while the process group survives the owner', () => {
    const match = matchProcessIdentity(lease(), {
      ...deadOwner,
      runProcessGroupMembersPs: () => ({ status: 0, stdout: ' 700 999 S+\n', stderr: '' }),
      listProcessCwds: () => [],
      listProcessesWithCapability: () => [],
    });

    expect(match).toEqual({ status: 'running' });
  });

  it('fails closed when the process group cannot be observed', () => {
    const match = matchProcessIdentity(lease(), {
      ...deadOwner,
      runProcessGroupMembersPs: () => ({ status: 1, stdout: '', stderr: 'denied' }),
      listProcessCwds: () => [],
      listProcessesWithCapability: () => [],
    });

    expect(match.status).toBe('unknown');
  });

  it('keeps the under-root check authoritative when no process group is declared', () => {
    const withoutGroup = identity({
      maintenanceProjectRoot: '/repo',
      maintenanceBaselineProjectPids: [321],
    });

    const match = matchProcessIdentity(withoutGroup, {
      ...deadOwner,
      listProcessCwds: () => [{ pid: 777, cwd: '/repo/src' }],
    });

    expect(match).toEqual({ status: 'running' });
  });
});
