import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { acquireHostMaintenanceLease } from '../src/shared/host-runtime/maintenance-lock.js';

import {
  collectSample,
  isProjectHostProcess,
  type CutoverCommandRunner,
  type Stage4eCutoverDependencies,
  type Stage4eCutoverSample,
  unresolvedCutoverResources,
  verifyStage4eCutover,
  verifyStage4eScopedZeroState,
  verifyStage4eRollbackUnderLease,
} from './verify-stage4e-cutover.js';

const INSTALL_ID = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';
const roots: string[] = [];

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-stage4e-cutover-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'install-id'), `${INSTALL_ID}\n`, { mode: 0o600 });
  return root;
}

function emptyInstallOwnership(): Stage4eCutoverSample['installOwnership'] {
  return {
    runtimeContainers: [],
    ledgerContainers: [],
    backingContainers: [],
    remaining: [],
    discoveryErrors: [],
  };
}

function emptySample(): Stage4eCutoverSample {
  return {
    observedAt: '2026-08-07T00:00:00.000Z',
    readyExists: false,
    lockExists: false,
    controlSocketExists: false,
    hostProcesses: [],
    supervisor: { observations: [], discoveryErrors: [] },
    listeningPorts: { '3000': [], '3001': [], '3010': [], '3200': [], '9877': [] },
    legacyOwnership: { runtime: [], backing: [] },
    installOwnership: emptyInstallOwnership(),
  };
}

function systemdProperties(
  overrides: Partial<
    Record<
      'LoadState' | 'ActiveState' | 'SubState' | 'FragmentPath' | 'ExecStart' | 'WorkingDirectory' | 'Restart',
      string
    >
  > = {},
): string {
  return `${Object.entries({
    LoadState: 'not-found',
    ActiveState: 'inactive',
    SubState: 'dead',
    FragmentPath: '',
    ExecStart: '{ }',
    WorkingDirectory: '',
    Restart: 'no',
    ...overrides,
  })
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')}\n`;
}

function commandResult(status: number, stdout = '', stderr = '') {
  return { status, stdout, stderr };
}

function baseRunner(
  systemdFor: (scope: 'user' | 'system') => string = () => systemdProperties(),
): CutoverCommandRunner {
  return (file, args) => {
    if (file === 'ps') return commandResult(0);
    if (file === 'lsof') return commandResult(1);
    if (file === 'git') return commandResult(0, 'd467e07b282e2119d27799a866cbc6c134f2b36b\n');
    if (file === 'systemctl') return commandResult(0, systemdFor(args[0] === '--user' ? 'user' : 'system'));
    if (file === 'launchctl') return commandResult(113, '', 'Could not find service');
    throw new Error(`Unexpected command: ${file} ${args.join(' ')}`);
  };
}

function dependencies(runCommand: CutoverCommandRunner = baseRunner()): Stage4eCutoverDependencies {
  return {
    platform: 'linux',
    runCommand,
    discoverSupervisorNames: () => ({ launchdLabels: [], systemdUnitNames: [] }),
    inspectLegacyOwnership: () => ({ runtime: [], backing: [] }),
    inspectInstallOwnership: () => emptyInstallOwnership(),
    now: () => new Date('2026-08-07T00:00:00.000Z'),
    sleep: async () => undefined,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('Stage 4e pre-build cutover proof', () => {
  it('recognizes a relative dist/index.js command only when its process cwd is this checkout', () => {
    expect(isProjectHostProcess('node dist/index.js', '/repo', '/repo')).toBe(true);
    expect(isProjectHostProcess('node ./dist/index.js', '/repo', '/repo')).toBe(true);
    expect(isProjectHostProcess('node dist/index.js', '/other', '/repo')).toBe(false);
  });

  it('accepts only a sample with every ownership and process surface empty', () => {
    expect(unresolvedCutoverResources(emptySample())).toEqual([]);
  });

  it('reports every independent unresolved resource instead of stopping at the first', () => {
    const sample = emptySample();
    sample.readyExists = true;
    sample.lockExists = true;
    sample.controlSocketExists = true;
    sample.hostProcesses = [{ pid: 41, command: 'node /repo/dist/index.js', cwd: '/repo' }];
    sample.supervisor = {
      observations: [{ kind: 'launchd', target: 'gui/501/com.nanoclaw', loaded: true, detail: 'state = waiting' }],
      discoveryErrors: ['systemd-system supervision discovery failed'],
    };
    sample.listeningPorts['3001'] = [42];
    sample.legacyOwnership = { runtime: ['old-container'], backing: [43] };
    sample.installOwnership = {
      runtimeContainers: ['new-container'],
      ledgerContainers: ['recorded-container'],
      backingContainers: ['recorded-container'],
      remaining: ['new-container', 'recorded-container'],
      discoveryErrors: ['runtime listing failed: unavailable'],
    };

    expect(unresolvedCutoverResources(sample)).toEqual(
      expect.arrayContaining([
        'ready record exists',
        'host lock exists',
        'Host control socket exists',
        'Host processes: 41',
        'launchd supervision is loaded',
        'systemd-system supervision discovery failed',
        'port 3001 listeners: 42',
        'legacy runtime containers: old-container',
        'legacy backing helpers: 43',
        'install-labelled containers: new-container',
        'recorded container names: recorded-container',
        'install backing helpers: recorded-container',
        'remaining owned containers: new-container,recorded-container',
        'runtime listing failed: unavailable',
      ]),
    );
  });

  it('queries both systemd managers even when neither unit file exists', () => {
    const root = makeRoot();
    const calls: string[][] = [];
    const runner: CutoverCommandRunner = (file, args, options) => {
      if (file === 'systemctl') calls.push(args);
      return baseRunner()(file, args, options);
    };

    const sample = collectSample(root, INSTALL_ID, dependencies(runner));

    expect(calls).toHaveLength(2);
    expect(calls.some((args) => args[0] === '--user' && args[1] === 'show')).toBe(true);
    expect(calls.some((args) => args[0] === 'show')).toBe(true);
    expect(unresolvedCutoverResources(sample)).toEqual([]);
  });

  it('uses install-scoped supervisor names for the inverse rollback proof', async () => {
    const root = makeRoot();
    const calls: Array<{ file: string; args: string[] }> = [];
    const runner: CutoverCommandRunner = (file, args, options) => {
      if (file === 'systemctl' || file === 'launchctl') calls.push({ file, args });
      return baseRunner()(file, args, options);
    };

    await verifyStage4eScopedZeroState(root, undefined, 0, dependencies(runner));

    expect(calls.filter((call) => call.file === 'systemctl')).toHaveLength(4);
    expect(
      calls
        .filter((call) => call.file === 'systemctl')
        .every((call) => call.args.includes(`nanoclaw-${INSTALL_ID}.service`)),
    ).toBe(true);
    const evidence = JSON.parse(
      fs.readFileSync(path.join(root, 'data', 'migrations', 'stage4e-scoped-zero-state-evidence.json'), 'utf8'),
    );
    expect(evidence.command).toBe('verify-stage4e-scoped-zero-state');
  });

  it('does not write rollback evidence while any install-labelled container remains', async () => {
    const root = makeRoot();
    const evidencePath = path.join(root, 'data', 'migrations', 'stage4e-scoped-zero-state-evidence.json');
    const deps = dependencies();
    deps.inspectInstallOwnership = () => ({
      ...emptyInstallOwnership(),
      runtimeContainers: ['owned-container'],
      remaining: ['owned-container'],
    });

    await expect(verifyStage4eScopedZeroState(root, evidencePath, 0, deps)).rejects.toThrow(
      'Stage 4e scoped-zero-state is not safe',
    );
    expect(fs.existsSync(evidencePath)).toBe(false);
  });

  it('allows only the exact transaction maintenance lock during rollback sampling', async () => {
    const root = makeRoot();
    const lease = acquireHostMaintenanceLease(root);
    try {
      const evidence = await verifyStage4eScopedZeroState(root, undefined, 0, {
        ...dependencies(),
        expectedMaintenanceIdentity: lease.identity,
      });
      expect(evidence.samples.every((sample) => sample.lockExists)).toBe(true);
      expect(evidence.samples.every((sample) => sample.expectedMaintenanceLock === 'matches')).toBe(true);
    } finally {
      expect(lease.release()).toBe(true);
    }
  });

  it('checks global and scoped supervisors under the transaction lock without creating reusable evidence', async () => {
    const root = makeRoot();
    const oldEvidence = path.join(root, 'data', 'migrations', 'stage4e-scoped-zero-state-evidence.json');
    fs.mkdirSync(path.dirname(oldEvidence), { recursive: true });
    fs.writeFileSync(oldEvidence, '{"ok":true,"stale":true}\n');
    const calls: Array<{ file: string; args: string[] }> = [];
    const runner: CutoverCommandRunner = (file, args, options) => {
      if (file === 'systemctl' || file === 'launchctl') calls.push({ file, args });
      return baseRunner()(file, args, options);
    };
    const lease = acquireHostMaintenanceLease(root);
    try {
      const samples = await verifyStage4eRollbackUnderLease(root, lease.identity, 0, dependencies(runner));
      expect(samples).toHaveLength(2);
      const systemdCalls = calls.filter((call) => call.file === 'systemctl');
      expect(systemdCalls).toHaveLength(8);
      expect(systemdCalls.some((call) => call.args.includes('nanoclaw.service'))).toBe(true);
      expect(systemdCalls.some((call) => call.args.includes(`nanoclaw-${INSTALL_ID}.service`))).toBe(true);
      expect(fs.readFileSync(oldEvidence, 'utf8')).toBe('{"ok":true,"stale":true}\n');
    } finally {
      expect(lease.release()).toBe(true);
    }
  });

  it('queries an older UUID supervisor discovered from the same checkout', () => {
    const root = makeRoot();
    const oldUnit = 'nanoclaw-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.service';
    const calls: string[][] = [];
    const runner: CutoverCommandRunner = (file, args, options) => {
      if (file === 'systemctl') {
        calls.push(args);
        if (args.includes(oldUnit) && args[0] === '--user') {
          return commandResult(
            0,
            systemdProperties({
              LoadState: 'loaded',
              ActiveState: 'inactive',
              SubState: 'dead',
              FragmentPath: `/tmp/${oldUnit}`,
              ExecStart: `{ path=/usr/bin/node ; argv[]=/usr/bin/node ${root}/dist/index.js ; }`,
              WorkingDirectory: root,
              Restart: 'on-failure',
            }),
          );
        }
      }
      return baseRunner()(file, args, options);
    };
    const deps = dependencies(runner);
    deps.discoverSupervisorNames = () => ({ launchdLabels: [], systemdUnitNames: [oldUnit] });

    const sample = collectSample(root, INSTALL_ID, deps);

    expect(calls.some((args) => args.includes(oldUnit))).toBe(true);
    expect(unresolvedCutoverResources(sample)).toContain('systemd-user supervision is loaded');
  });

  it('rejects a same-checkout supervisor definition even when the manager has not loaded it', () => {
    const root = makeRoot();
    const unitPath = `/etc/systemd/system/nanoclaw-${INSTALL_ID}.service`;
    const deps = dependencies();
    deps.discoverSupervisorNames = () => ({
      launchdLabels: [],
      systemdUnitNames: [],
      currentRootSystemdDefinitionPaths: [unitPath],
    });

    const sample = collectSample(root, INSTALL_ID, deps);

    expect(unresolvedCutoverResources(sample)).toContain(
      `NanoClaw supervisor definition files still point at this checkout: ${unitPath}`,
    );
  });

  it.each(['user', 'system'] as const)('rejects a cached %s unit after its unit file was removed', (cachedScope) => {
    const root = makeRoot();
    const sample = collectSample(
      root,
      INSTALL_ID,
      dependencies(
        baseRunner((scope) =>
          scope === cachedScope
            ? systemdProperties({
                LoadState: 'loaded',
                FragmentPath: '/etc/systemd/system/nanoclaw.service',
                ExecStart: '{ path=/usr/bin/node ; argv[]=/usr/bin/node /repo/dist/index.js ; }',
                WorkingDirectory: '/repo',
                Restart: 'on-failure',
              })
            : systemdProperties(),
        ),
      ),
    );

    expect(unresolvedCutoverResources(sample)).toContain(`systemd-${cachedScope} supervision is loaded`);
  });

  it('rejects a system service observed between crash restarts', () => {
    const root = makeRoot();
    const sample = collectSample(
      root,
      INSTALL_ID,
      dependencies(
        baseRunner((scope) =>
          scope === 'system'
            ? systemdProperties({
                LoadState: 'loaded',
                ActiveState: 'activating',
                SubState: 'auto-restart',
                Restart: 'on-failure',
              })
            : systemdProperties(),
        ),
      ),
    );

    expect(sample.hostProcesses).toEqual([]);
    expect(Object.values(sample.listeningPorts).flat()).toEqual([]);
    expect(unresolvedCutoverResources(sample)).toContain('systemd-system supervision is loaded');
  });

  it.each(['LoadState', 'ActiveState', 'SubState', 'FragmentPath', 'ExecStart', 'WorkingDirectory', 'Restart'])(
    'fails closed when a systemd manager omits %s',
    (property) => {
      const root = makeRoot();
      const runner = baseRunner((scope) =>
        scope === 'user' ? systemdProperties().replace(new RegExp(`^${property}=.*\\n`, 'm'), '') : systemdProperties(),
      );

      const sample = collectSample(root, INSTALL_ID, dependencies(runner));

      expect(unresolvedCutoverResources(sample)).toContain(
        `systemd-user supervision discovery omitted properties: ${property}`,
      );
    },
  );

  it('treats a loaded but inactive or throttled launchd job as supervision', () => {
    const root = makeRoot();
    const runner: CutoverCommandRunner = (file, args, options) => {
      if (file === 'launchctl')
        return commandResult(0, 'state = waiting\nlast exit code = 0\nthrottle interval = 60\n');
      return baseRunner()(file, args, options);
    };

    const sample = collectSample(root, INSTALL_ID, {
      ...dependencies(runner),
      platform: 'darwin',
      uid: 501,
    });

    expect(unresolvedCutoverResources(sample)).toContain('launchd supervision is loaded');
  });

  it('runs two clean samples and atomically records missing-dist evidence', async () => {
    const root = makeRoot();
    const evidencePath = path.join(root, 'data', 'migrations', 'stage4e-cutover-evidence.json');
    const order: string[] = [];
    const rename = vi.spyOn(fs, 'renameSync');
    const deps = dependencies();
    deps.sampleCollector = () => {
      order.push('sample');
      return emptySample();
    };
    deps.sleep = async () => {
      order.push('sleep');
    };

    const evidence = await verifyStage4eCutover(root, evidencePath, 0, deps);

    expect(order).toEqual(['sample', 'sleep', 'sample']);
    expect(evidence.outgoingDistState).toBe('missing');
    expect(evidence.outgoingDistSha256).toBeNull();
    expect(evidence.samples).toHaveLength(2);
    expect(rename).toHaveBeenCalledTimes(1);
    expect(String(rename.mock.calls[0]?.[0])).toContain(`${evidencePath}.tmp.`);
    expect(rename.mock.calls[0]?.[1]).toBe(evidencePath);
    expect(JSON.parse(fs.readFileSync(evidencePath, 'utf8'))).toEqual(evidence);
    expect(fs.readdirSync(path.dirname(evidencePath)).filter((name) => name.includes('.tmp.'))).toEqual([]);
    expect(fs.statSync(evidencePath).mode & 0o777).toBe(0o600);
  });

  it.each([1, 2])('does not write evidence when sample %i finds a runtime object', async (unsafeSample) => {
    const root = makeRoot();
    const evidencePath = path.join(root, 'data', 'migrations', 'stage4e-cutover-evidence.json');
    let sampleCalls = 0;
    const deps = dependencies();
    deps.sampleCollector = () => {
      sampleCalls += 1;
      if (sampleCalls !== unsafeSample) return emptySample();
      const sample = emptySample();
      sample.installOwnership.runtimeContainers = ['late-container'];
      sample.installOwnership.remaining = ['late-container'];
      return sample;
    };

    await expect(verifyStage4eCutover(root, evidencePath, 0, deps)).rejects.toThrow(
      new RegExp(`sample ${unsafeSample}: install-labelled containers: late-container`),
    );
    expect(sampleCalls).toBe(2);
    expect(fs.existsSync(evidencePath)).toBe(false);
  });

  it('deletes stale success evidence before a failing rerun', async () => {
    const root = makeRoot();
    const evidencePath = path.join(root, 'data', 'migrations', 'stage4e-cutover-evidence.json');
    fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
    fs.writeFileSync(evidencePath, '{"ok":true,"stale":true}\n');
    const deps = dependencies();
    deps.sampleCollector = () => {
      const sample = emptySample();
      sample.readyExists = true;
      return sample;
    };

    await expect(verifyStage4eCutover(root, evidencePath, 0, deps)).rejects.toThrow('ready record exists');
    expect(fs.existsSync(evidencePath)).toBe(false);
  });

  it('rejects a source or dist change during the two samples', async () => {
    const root = makeRoot();
    const evidencePath = path.join(root, 'data', 'migrations', 'stage4e-cutover-evidence.json');
    const outgoingEntry = path.join(root, 'dist', 'index.js');
    let samples = 0;
    const deps = dependencies();
    deps.sampleCollector = () => {
      samples += 1;
      if (samples === 2) {
        fs.mkdirSync(path.dirname(outgoingEntry), { recursive: true });
        fs.writeFileSync(outgoingEntry, '// changed while verifying');
      }
      return emptySample();
    };

    await expect(verifyStage4eCutover(root, evidencePath, 0, deps)).rejects.toThrow('Outgoing source or dist changed');
    expect(fs.existsSync(evidencePath)).toBe(false);
  });
});
