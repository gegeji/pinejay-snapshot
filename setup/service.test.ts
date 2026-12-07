import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { describe, it, expect, vi } from 'vitest';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});
vi.mock('../src/shared/host-lifecycle/systemd-user-bus.js', () => ({
  systemdUserBusEnvironment: () => ({ XDG_RUNTIME_DIR: '/run/user/993' }),
}));

import {
  assertSystemdServiceOwnedBeforeRewrite,
  generateLaunchdPlist,
  generateNohupWrapper,
  generateSystemdUnit,
  neutralizeStage4eSupervisorForRollback,
  prepareServiceBuild,
  ServicePreparationError,
  setupLaunchd,
  setupNohupService,
  setupSystemd,
  startHostThroughLifecycleScript,
  stopHostBeforeServiceBuild,
  unloadOwnedLaunchdJobBeforeRewrite,
} from './service.js';

const INSTALL_ID = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';
const LAUNCHD_LABEL = `com.pinejay.${INSTALL_ID}`;
const SYSTEMD_UNIT_NAME = `nanoclaw-${INSTALL_ID}.service`;

function noAdditionalSupervisors() {
  return {
    launchdLabels: ['com.nanoclaw', LAUNCHD_LABEL],
    systemdUnitNames: ['nanoclaw.service', SYSTEMD_UNIT_NAME],
    additionalLaunchdLabels: [],
    additionalSystemdUnitNames: [],
    currentRootLaunchdDefinitionPaths: [],
    currentRootLaunchdManagerTargets: [],
    currentRootLaunchdManagerPids: {},
    currentRootLaunchdManagerStates: {},
    currentRootSystemdDefinitionPaths: [],
    currentRootSystemdManagerTargets: [],
    currentRootSystemdManagerPids: {},
    currentRootSystemdManagerStates: {},
  };
}

function fakeMaintenanceLease() {
  return {
    identity: {
      formatVersion: 2 as const,
      installId: '718112d3-78ab-4f5e-8d1a-138d2f5615f0',
      pid: process.pid,
      pidStartedAt: '2026-08-07T00:00:00.000Z',
      startNonce: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    },
    assertOwned(): void {},
    release(): boolean {
      return true;
    },
  };
}

const generatePlist = (nodePath: string, projectRoot: string, homeDir: string): string =>
  generateLaunchdPlist({ nodePath, projectRoot, homeDir, installId: INSTALL_ID });

const systemdUnit = (nodePath: string, projectRoot: string, homeDir: string, isSystem: boolean): string =>
  generateSystemdUnit({ nodePath, projectRoot, homeDir, isSystem, installId: INSTALL_ID });

function launchdContract(projectRoot: string, nodePath: string, homeDir: string): string {
  return JSON.stringify({
    Label: LAUNCHD_LABEL,
    ProgramArguments: [nodePath, path.join(projectRoot, 'dist', 'index.js')],
    WorkingDirectory: projectRoot,
    RunAtLoad: true,
    KeepAlive: { SuccessfulExit: false },
    ExitTimeOut: 240,
    ThrottleInterval: 60,
    EnvironmentVariables: {
      HOME: homeDir,
      PATH: `/usr/local/bin:/usr/bin:/bin:${homeDir}/.local/bin`,
      NANOCLAW_INSTALL_ID: INSTALL_ID,
      NANOCLAW_SUPERVISOR_CONTRACT: 'stage4e-v2',
    },
    StandardOutPath: path.join(homeDir, 'Library', 'Logs', 'Pinejay', 'pinejay.log'),
    StandardErrorPath: path.join(homeDir, 'Library', 'Logs', 'Pinejay', 'pinejay.error.log'),
  });
}

function launchdManagerContract(
  projectRoot: string,
  nodePath: string,
  definitionPath: string,
  overrides: { projectRoot?: string; definitionPath?: string; argv?: string[] } = {},
): string {
  const observedRoot = overrides.projectRoot ?? projectRoot;
  const argv = overrides.argv ?? [nodePath, path.join(observedRoot, 'dist', 'index.js')];
  const observedDefinition = overrides.definitionPath ?? definitionPath;
  const homeDir = path.dirname(path.dirname(path.dirname(observedDefinition)));
  return `gui/501/${LAUNCHD_LABEL} = {
path = ${observedDefinition}
program = ${nodePath}
arguments = {
${argv.map((value) => `  ${value}`).join('\n')}
}
working directory = ${observedRoot}
state = not running
stdout path = ${path.join(homeDir, 'Library', 'Logs', 'Pinejay', 'pinejay.log')}
stderr path = ${path.join(homeDir, 'Library', 'Logs', 'Pinejay', 'pinejay.error.log')}
environment = {
  OSLogRateLimit => 64
  HOME => ${homeDir}
  PATH => /usr/local/bin:/usr/bin:/bin:${homeDir}/.local/bin
  NANOCLAW_INSTALL_ID => ${INSTALL_ID}
  NANOCLAW_SUPERVISOR_CONTRACT => stage4e-v2
  XPC_SERVICE_NAME => ${LAUNCHD_LABEL}
}
minimum runtime = 60
exit timeout = 240
semaphores = {
  successful exit => 0
}
properties = keepalive | runatload
}
`;
}

function systemdManagerContract(overrides: Partial<Record<string, string>> = {}): string {
  return `${Object.entries({
    LoadState: 'not-found',
    ActiveState: 'inactive',
    SubState: 'dead',
    MainPID: '0',
    Job: '',
    FragmentPath: '',
    DropInPaths: '',
    ExecStart: '{ }',
    ExecStartPre: '{ }',
    ExecStartPost: '{ }',
    ExecStop: '{ }',
    ExecStopPost: '{ }',
    ExecReload: '{ }',
    WorkingDirectory: '',
    Environment: '',
    EnvironmentFiles: '',
    StandardOutput: overrides.LoadState === 'loaded' ? 'append' : 'inherit',
    StandardError: overrides.LoadState === 'loaded' ? 'append' : 'inherit',
    NeedDaemonReload: 'no',
    Restart: 'no',
    RestartUSec: overrides.LoadState === 'loaded' ? '5s' : '100ms',
    RestartForceExitStatus: '[]',
    RestartPreventExitStatus: '[]',
    SuccessExitStatus: '[]',
    Type: overrides.LoadState === 'loaded' ? 'simple' : '',
    KillMode: overrides.LoadState === 'loaded' ? 'process' : 'control-group',
    ...overrides,
  })
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')}\n`;
}

describe('plist generation', () => {
  it('contains the correct label', () => {
    const plist = generatePlist('/usr/local/bin/node', '/home/user/nanoclaw', '/home/user');
    expect(plist).toContain(`<string>${LAUNCHD_LABEL}</string>`);
    expect(plist).toContain(`<string>${INSTALL_ID}</string>`);
    expect(plist).toContain('<string>stage4e-v2</string>');
  });

  it('uses the correct node path', () => {
    const plist = generatePlist('/opt/node/bin/node', '/home/user/nanoclaw', '/home/user');
    expect(plist).toContain('<string>/opt/node/bin/node</string>');
  });

  it('points to dist/index.js', () => {
    const plist = generatePlist('/usr/local/bin/node', '/home/user/nanoclaw', '/home/user');
    expect(plist).toContain('/home/user/nanoclaw/dist/index.js');
  });

  it('sets log paths', () => {
    const plist = generatePlist('/usr/local/bin/node', '/home/user/nanoclaw', '/home/user');
    expect(plist).toContain(path.join('/home/user', 'Library', 'Logs', 'Pinejay', 'pinejay.log'));
    expect(plist).toContain(path.join('/home/user', 'Library', 'Logs', 'Pinejay', 'pinejay.error.log'));
    expect(plist).not.toContain('/home/user/nanoclaw/logs/nanoclaw.log');
  });

  it('pairs KeepAlive with a ThrottleInterval of at least 60s', () => {
    const plist = generatePlist('/usr/local/bin/node', '/home/user/nanoclaw', '/home/user');
    expect(plist).toContain('<key>KeepAlive</key>');
    expect(plist).toContain('<key>ThrottleInterval</key>');
    const throttle = plist.match(/<key>ThrottleInterval<\/key>\s*<integer>(\d+)<\/integer>/);
    expect(throttle).not.toBeNull();
    expect(Number(throttle![1])).toBeGreaterThanOrEqual(60);
  });

  it('restarts crashes but leaves an authenticated zero exit stopped', () => {
    const plist = generatePlist('/usr/local/bin/node', '/home/user/nanoclaw', '/home/user');
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<dict>[\s\S]*<key>SuccessfulExit<\/key>\s*<false\/>/);
  });

  it('gives graceful shutdown the same 240-second budget as stop.sh', () => {
    const plist = generatePlist('/usr/local/bin/node', '/home/user/nanoclaw', '/home/user');
    expect(plist).toMatch(/<key>ExitTimeOut<\/key>\s*<integer>240<\/integer>/);
  });
});

describe('systemd unit generation', () => {
  it('user unit uses default.target', () => {
    const unit = systemdUnit('/usr/bin/node', '/home/user/nanoclaw', '/home/user', false);
    expect(unit).toContain('WantedBy=default.target');
  });

  it('system unit uses multi-user.target', () => {
    const unit = systemdUnit('/usr/bin/node', '/home/user/nanoclaw', '/home/user', true);
    expect(unit).toContain('WantedBy=multi-user.target');
  });

  it('contains restart policy', () => {
    const unit = systemdUnit('/usr/bin/node', '/home/user/nanoclaw', '/home/user', false);
    expect(unit).toContain('Restart=on-failure');
    expect(unit).toContain('RestartSec=5');
  });

  it('uses KillMode=process to preserve detached children', () => {
    const unit = systemdUnit('/usr/bin/node', '/home/user/nanoclaw', '/home/user', false);
    expect(unit).toContain('KillMode=process');
  });

  it('sets correct ExecStart', () => {
    const unit = systemdUnit('/usr/bin/node', '/srv/nanoclaw', '/home/user', false);
    expect(unit).toContain('ExecStart="/usr/bin/node" "/srv/nanoclaw/dist/index.js"');
  });

  it('publishes the install and supervisor contract to systemd', () => {
    const unit = systemdUnit('/usr/bin/node', '/srv/nanoclaw', '/home/user', false);
    expect(unit).toContain(`Environment="NANOCLAW_INSTALL_ID=${INSTALL_ID}"`);
    expect(unit).toContain('Environment="NANOCLAW_SUPERVISOR_CONTRACT=stage4e-v2"');
  });

  it('quotes spaces and escapes literal percent specifiers in every path-bearing directive', () => {
    const unit = systemdUnit('/opt/Node 24%/bin/node', '/srv/Nano Claw%prod', '/home/Test User%', false);
    expect(unit).toContain('ExecStart="/opt/Node 24%%/bin/node" "/srv/Nano Claw%%prod/dist/index.js"');
    expect(unit).toContain('WorkingDirectory="/srv/Nano Claw%%prod"');
    expect(unit).toContain('Environment="HOME=/home/Test User%%"');
    expect(unit).toContain('StandardOutput="append:/srv/Nano Claw%%prod/logs/nanoclaw.log"');
  });
});

describe('systemd setup ownership preflight', () => {
  it('accepts one owned user unit only after querying user and system managers', () => {
    const userUnitPath = path.join('/home/user', '.config', 'systemd', 'user', SYSTEMD_UNIT_NAME);
    const calls: string[] = [];

    expect(() =>
      assertSystemdServiceOwnedBeforeRewrite(
        {
          projectRoot: '/repo',
          nodePath: '/node',
          homeDir: '/home/user',
          installId: INSTALL_ID,
          desiredScope: 'user',
        },
        {
          existsSync: (filePath) => filePath === userUnitPath,
          readFileSync: () => systemdUnit('/node', '/repo', '/home/user', false),
          queryManager: (scope, unitName) => {
            calls.push(`${scope}:${unitName}`);
            if (scope === 'user' && unitName === SYSTEMD_UNIT_NAME) {
              return systemdManagerContract({
                LoadState: 'loaded',
                FragmentPath: userUnitPath,
                ExecStart: '{ path=/node ; argv[]=/node /repo/dist/index.js ; }',
                WorkingDirectory: '/repo',
                Environment: `HOME=/home/user PATH=/usr/local/bin:/usr/bin:/bin:/home/user/.local/bin NANOCLAW_INSTALL_ID=${INSTALL_ID} NANOCLAW_SUPERVISOR_CONTRACT=stage4e-v2`,
                Restart: 'on-failure',
              });
            }
            return systemdManagerContract();
          },
        },
      ),
    ).not.toThrow();

    expect(calls).toEqual([
      'user:nanoclaw.service',
      `user:${SYSTEMD_UNIT_NAME}`,
      'system:nanoclaw.service',
      `system:${SYSTEMD_UNIT_NAME}`,
    ]);
  });

  it.each([
    ['FragmentPath', { FragmentPath: '/foreign/nanoclaw.service' }],
    ['ExecStart', { ExecStart: '{ path=/foreign/node ; argv[]=/foreign/node /repo/dist/index.js ; }' }],
    ['WorkingDirectory', { WorkingDirectory: '/foreign' }],
    ['Environment', { Environment: 'NANOCLAW_INSTALL_ID=foreign NANOCLAW_SUPERVISOR_CONTRACT=stage4e-v2' }],
  ] as const)('rejects a cached desired-scope unit with foreign %s', (_field, override) => {
    const userUnitPath = path.join('/home/user', '.config', 'systemd', 'user', SYSTEMD_UNIT_NAME);
    expect(() =>
      assertSystemdServiceOwnedBeforeRewrite(
        {
          projectRoot: '/repo',
          nodePath: '/node',
          homeDir: '/home/user',
          installId: INSTALL_ID,
          desiredScope: 'user',
        },
        {
          existsSync: () => false,
          queryManager: (scope, unitName) => {
            if (scope === 'user' && unitName === SYSTEMD_UNIT_NAME) {
              return systemdManagerContract({
                LoadState: 'loaded',
                FragmentPath: userUnitPath,
                ExecStart: '{ path=/node ; argv[]=/node /repo/dist/index.js ; }',
                WorkingDirectory: '/repo',
                Environment: `HOME=/home/user PATH=/usr/local/bin:/usr/bin:/bin:/home/user/.local/bin NANOCLAW_INSTALL_ID=${INSTALL_ID} NANOCLAW_SUPERVISOR_CONTRACT=stage4e-v2`,
                Restart: 'on-failure',
                ...override,
              });
            }
            return systemdManagerContract();
          },
        },
      ),
    ).toThrow(
      /unexpected definition path|exact NanoClaw executable and argv|exact crash-only manager contract|environment must contain exactly/,
    );
  });

  it('rejects an opposite-scope cached unit even when its fields match this checkout', () => {
    const systemUnitDir = '/test/systemd/system';
    const systemUnitPath = path.join(systemUnitDir, SYSTEMD_UNIT_NAME);
    expect(() =>
      assertSystemdServiceOwnedBeforeRewrite(
        {
          projectRoot: '/repo',
          nodePath: '/node',
          homeDir: '/home/user',
          installId: INSTALL_ID,
          desiredScope: 'user',
        },
        {
          existsSync: () => false,
          systemUnitDir,
          queryManager: (scope, unitName) =>
            scope === 'system' && unitName === SYSTEMD_UNIT_NAME
              ? systemdManagerContract({
                  LoadState: 'loaded',
                  FragmentPath: systemUnitPath,
                  ExecStart: '{ path=/node ; argv[]=/node /repo/dist/index.js ; }',
                  WorkingDirectory: '/repo',
                  Environment: `HOME=/home/user PATH=/usr/local/bin:/usr/bin:/bin:/home/user/.local/bin NANOCLAW_INSTALL_ID=${INSTALL_ID} NANOCLAW_SUPERVISOR_CONTRACT=stage4e-v2`,
                  Restart: 'on-failure',
                })
              : systemdManagerContract(),
        },
      ),
    ).toThrow('Opposite-scope system');
  });

  it.each(['user', 'system'] as const)('rejects a cached legacy global unit in the %s manager', (legacyScope) => {
    expect(() =>
      assertSystemdServiceOwnedBeforeRewrite(
        {
          projectRoot: '/repo',
          nodePath: '/node',
          homeDir: '/home/user',
          installId: INSTALL_ID,
          desiredScope: 'user',
        },
        {
          existsSync: () => false,
          queryManager: (scope, unitName) =>
            scope === legacyScope && unitName === 'nanoclaw.service'
              ? systemdManagerContract({
                  LoadState: 'not-found',
                  FragmentPath: '/foreign/nanoclaw.service',
                  ExecStart: '{ path=/foreign/node ; argv[]=/foreign/node /foreign/dist/index.js ; }',
                  WorkingDirectory: '/foreign',
                  Environment: 'NANOCLAW_SUPERVISOR_CONTRACT=legacy',
                  Restart: 'always',
                })
              : systemdManagerContract(),
        },
      ),
    ).toThrow(`Legacy global ${legacyScope}`);
  });

  it('fails closed when either manager cannot be queried', () => {
    expect(() =>
      assertSystemdServiceOwnedBeforeRewrite(
        {
          projectRoot: '/repo',
          nodePath: '/node',
          homeDir: '/home/user',
          installId: INSTALL_ID,
          desiredScope: 'user',
        },
        {
          existsSync: () => false,
          queryManager: (scope) => {
            if (scope === 'system') throw new Error('system manager unavailable');
            return systemdManagerContract();
          },
        },
      ),
    ).toThrow('system manager unavailable');
  });

  it.each(['FragmentPath', 'ExecStart', 'WorkingDirectory'])(
    'fails closed when manager output omits %s',
    (property) => {
      expect(() =>
        assertSystemdServiceOwnedBeforeRewrite(
          {
            projectRoot: '/repo',
            nodePath: '/node',
            homeDir: '/home/user',
            installId: INSTALL_ID,
            desiredScope: 'user',
          },
          {
            existsSync: () => false,
            queryManager: (scope, unitName) =>
              scope === 'user' && unitName === SYSTEMD_UNIT_NAME
                ? systemdManagerContract().replace(new RegExp(`^${property}=.*\\n`, 'm'), '')
                : systemdManagerContract(),
          },
        ),
      ).toThrow(`omitted ${property}`);
    },
  );

  it('reads an omitted Environment as unset instead of a broken manager response', () => {
    const userUnitPath = path.join('/home/user', '.config', 'systemd', 'user', SYSTEMD_UNIT_NAME);
    const withoutEnvironment = (contract: string) => contract.replace(/^Environment=.*\n/m, '');
    const input = {
      projectRoot: '/repo',
      nodePath: '/node',
      homeDir: '/home/user',
      installId: INSTALL_ID,
      desiredScope: 'user',
    } as const;

    expect(() =>
      assertSystemdServiceOwnedBeforeRewrite(input, {
        existsSync: () => false,
        queryManager: (scope, unitName) =>
          scope === 'user' && unitName === SYSTEMD_UNIT_NAME
            ? withoutEnvironment(systemdManagerContract())
            : systemdManagerContract(),
      }),
    ).not.toThrow();

    expect(() =>
      assertSystemdServiceOwnedBeforeRewrite(input, {
        existsSync: () => false,
        queryManager: (scope, unitName) =>
          scope === 'user' && unitName === SYSTEMD_UNIT_NAME
            ? withoutEnvironment(
                systemdManagerContract({
                  LoadState: 'loaded',
                  FragmentPath: userUnitPath,
                  ExecStart: '{ path=/node ; argv[]=/node /repo/dist/index.js ; }',
                  WorkingDirectory: '/repo',
                  Restart: 'on-failure',
                }),
              )
            : systemdManagerContract(),
      }),
    ).toThrow('environment must contain exactly');
  });

  it('does not overwrite a foreign on-disk unit before rejecting setup', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-systemd-foreign-'));
    const projectRoot = path.join(temp, 'project');
    const homeDir = path.join(temp, 'home');
    const unitPath = path.join(homeDir, '.config', 'systemd', 'user', SYSTEMD_UNIT_NAME);
    const foreign = systemdUnit('/node', '/foreign/checkout', homeDir, false);
    fs.mkdirSync(path.dirname(unitPath), { recursive: true });
    fs.writeFileSync(unitPath, foreign);
    try {
      expect(() =>
        setupSystemd(projectRoot, '/node', homeDir, () => undefined, {
          installIdImpl: INSTALL_ID,
          runningAsRoot: false,
          discoverSupervisorsImpl: noAdditionalSupervisors,
          ownershipDeps: { queryManager: () => systemdManagerContract() },
        }),
      ).toThrow('exact NanoClaw executable and argv');
      expect(fs.readFileSync(unitPath, 'utf8')).toBe(foreign);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it('rejects legacy on-disk units before querying or writing manager state', () => {
    let queried = false;
    expect(() =>
      assertSystemdServiceOwnedBeforeRewrite(
        {
          projectRoot: '/repo',
          nodePath: '/node',
          homeDir: '/home/user',
          installId: INSTALL_ID,
          desiredScope: 'user',
        },
        {
          existsSync: (filePath) => filePath.endsWith('/nanoclaw.service'),
          queryManager: () => {
            queried = true;
            return systemdManagerContract();
          },
        },
      ),
    ).toThrow('Legacy global user');
    expect(queried).toBe(false);
  });
});

describe('Stage 4e rollback supervisor neutralization', () => {
  it('refuses an older installation-specific supervisor that still targets this checkout', () => {
    expect(() =>
      neutralizeStage4eSupervisorForRollback(
        {
          platform: 'macos',
          projectRoot: '/repo',
          nodePath: '/node',
          homeDir: '/home/test',
          installId: INSTALL_ID,
        },
        {
          discoverSupervisors: () => ({
            ...noAdditionalSupervisors(),
            additionalLaunchdLabels: ['com.nanoclaw.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
          }),
        },
      ),
    ).toThrow('Older installation-specific supervisors');
  });

  it('boots out only the owned scoped LaunchAgent and parks its plist', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-rollback-launchd-'));
    const plistPath = path.join(homeDir, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(plistPath, 'owned plist');
    let loaded = true;
    const removals: string[] = [];
    try {
      const result = neutralizeStage4eSupervisorForRollback(
        {
          platform: 'macos',
          projectRoot: '/repo',
          nodePath: '/node',
          homeDir,
          installId: INSTALL_ID,
        },
        {
          now: () => 123,
          discoverSupervisors: noAdditionalSupervisors,
          launchdReadPlist: () => launchdContract('/repo', '/node', homeDir),
          launchdReadJob: (target) => {
            if (target.endsWith('/com.nanoclaw')) return null;
            return loaded ? launchdManagerContract('/repo', '/node', plistPath) : null;
          },
          launchdRemoveJob: (target) => {
            removals.push(target);
            loaded = false;
          },
        },
      );

      expect(result.kind).toBe('launchd');
      expect(removals).toHaveLength(1);
      expect(fs.existsSync(plistPath)).toBe(false);
      expect(result.parkedDefinition).not.toBeNull();
      expect(fs.readFileSync(result.parkedDefinition!, 'utf8')).toBe('owned plist');
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('disables an inactive owned systemd unit, parks it, reloads and verifies absence', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-rollback-systemd-'));
    const homeDir = path.join(temp, 'home');
    const systemUnitDir = path.join(temp, 'system');
    const unitPath = path.join(homeDir, '.config', 'systemd', 'user', SYSTEMD_UNIT_NAME);
    fs.mkdirSync(path.dirname(unitPath), { recursive: true });
    fs.writeFileSync(unitPath, systemdUnit('/node', '/repo', homeDir, false));
    const commands: string[] = [];
    const queryManager = (scope: 'user' | 'system', unitName: string): string => {
      if (unitName === 'nanoclaw.service') return systemdManagerContract();
      if (scope === 'user' && fs.existsSync(unitPath)) {
        return systemdManagerContract({
          LoadState: 'loaded',
          FragmentPath: unitPath,
          ExecStart: '{ path = /node ; argv[] = { /node ; /repo/dist/index.js ; } ; }',
          WorkingDirectory: '/repo',
          Environment: `HOME=${homeDir} PATH=/usr/local/bin:/usr/bin:/bin:${homeDir}/.local/bin NANOCLAW_INSTALL_ID=${INSTALL_ID} NANOCLAW_SUPERVISOR_CONTRACT=stage4e-v2`,
          Restart: 'on-failure',
        });
      }
      return systemdManagerContract();
    };
    try {
      const result = neutralizeStage4eSupervisorForRollback(
        {
          platform: 'linux',
          projectRoot: '/repo',
          nodePath: '/node',
          homeDir,
          installId: INSTALL_ID,
        },
        {
          now: () => 456,
          discoverSupervisors: noAdditionalSupervisors,
          systemUnitDir,
          systemdQueryManager: queryManager,
          systemdRun: (scope, args) => {
            commands.push(`${scope}:${args.join(' ')}`);
            return args[0] === 'show' ? 'ActiveState=inactive\nSubState=dead\n' : '';
          },
        },
      );

      expect(result.kind).toBe('systemd-user');
      expect(commands).toEqual([
        `user:show ${SYSTEMD_UNIT_NAME} --property=ActiveState --property=SubState`,
        `user:disable ${SYSTEMD_UNIT_NAME}`,
        'user:daemon-reload',
      ]);
      expect(fs.existsSync(unitPath)).toBe(false);
      expect(fs.readFileSync(result.parkedDefinition!, 'utf8')).toContain('WorkingDirectory="/repo"');
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it('does not disable or move a systemd unit that is still active', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-rollback-systemd-active-'));
    const homeDir = path.join(temp, 'home');
    const systemUnitDir = path.join(temp, 'system');
    const unitPath = path.join(homeDir, '.config', 'systemd', 'user', SYSTEMD_UNIT_NAME);
    fs.mkdirSync(path.dirname(unitPath), { recursive: true });
    const source = systemdUnit('/node', '/repo', homeDir, false);
    fs.writeFileSync(unitPath, source);
    let mutations = 0;
    try {
      expect(() =>
        neutralizeStage4eSupervisorForRollback(
          {
            platform: 'linux',
            projectRoot: '/repo',
            nodePath: '/node',
            homeDir,
            installId: INSTALL_ID,
          },
          {
            discoverSupervisors: noAdditionalSupervisors,
            systemUnitDir,
            systemdQueryManager: (scope, unitName) =>
              scope === 'user' && unitName === SYSTEMD_UNIT_NAME
                ? systemdManagerContract({
                    LoadState: 'loaded',
                    FragmentPath: unitPath,
                    ExecStart: '{ path = /node ; argv[] = { /node ; /repo/dist/index.js ; } ; }',
                    WorkingDirectory: '/repo',
                    Environment: `HOME=${homeDir} PATH=/usr/local/bin:/usr/bin:/bin:${homeDir}/.local/bin NANOCLAW_INSTALL_ID=${INSTALL_ID} NANOCLAW_SUPERVISOR_CONTRACT=stage4e-v2`,
                    Restart: 'on-failure',
                  })
                : systemdManagerContract(),
            systemdRun: (_scope, args) => {
              if (args[0] !== 'show') mutations += 1;
              return 'ActiveState=active\nSubState=running\n';
            },
          },
        ),
      ).toThrow('not inactive/dead');
      expect(mutations).toBe(0);
      expect(fs.readFileSync(unitPath, 'utf8')).toBe(source);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});

describe('WSL nohup fallback', () => {
  it('contains the shebang and safety flags without owning a second PID file', () => {
    const wrapper = generateNohupWrapper({ projectRoot: '/home/user/nanoclaw', nodePath: '/usr/bin/node' });

    expect(wrapper).toContain('#!/bin/bash');
    expect(wrapper).toContain('set -euo pipefail');
    expect(wrapper).not.toContain('nanoclaw.pid');
    expect(wrapper).not.toMatch(/\bkill\b/);
  });

  it('delegates stop and start to the repository lifecycle scripts', () => {
    const wrapper = generateNohupWrapper({ projectRoot: '/home/user/nanoclaw', nodePath: '/usr/bin/node' });

    expect(wrapper).toContain('bash "/home/user/nanoclaw/stop.sh"');
    expect(wrapper).toContain('exec bash "/home/user/nanoclaw/start.sh"');
    expect(wrapper).not.toContain('dist/index.js');
  });

  it('releases maintenance, reaches ready through start.sh, then emits success', () => {
    const order: string[] = [];
    setupNohupService('/repo', '/node', () => order.push('release'), {
      writeWrapperImpl: () => {
        order.push('write');
        return '/repo/start-nanoclaw.sh';
      },
      startHostImpl: () => order.push('start'),
      emitStatusImpl: () => order.push('success'),
    });
    expect(order).toEqual(['write', 'release', 'start', 'success']);
  });

  it('does not emit success when fallback start.sh fails', () => {
    const order: string[] = [];
    expect(() =>
      setupNohupService('/repo', '/node', () => order.push('release'), {
        writeWrapperImpl: () => '/repo/start-nanoclaw.sh',
        startHostImpl: () => {
          order.push('start');
          throw new Error('ready failed');
        },
        emitStatusImpl: () => order.push('success'),
      }),
    ).toThrow('ready failed');
    expect(order).toEqual(['release', 'start']);
  });
});

describe('setup lifecycle ordering', () => {
  it('finishes the outgoing stop before starting the build', () => {
    const order: string[] = [];
    const result = prepareServiceBuild('/repo', {
      existsSync: (filePath) => filePath === '/repo/dist/host-runtime/control-cli.js',
      runLifecycle: () => order.push('stop'),
      runBuild: () => order.push('build'),
      acquireLease: fakeMaintenanceLease,
      ensureInstallIdImpl: () => INSTALL_ID,
    });

    expect(result.stopResult).toBe('stopped');
    expect(order).toEqual(['stop', 'build']);
    result.release();
  });

  it('creates identity, acquires, checks, builds, checks and releases in that order', () => {
    const order: string[] = [];
    const result = prepareServiceBuild('/repo', {
      existsSync: (filePath) => filePath.endsWith('/control-cli.js'),
      runLifecycle: () => order.push('stop'),
      ensureInstallIdImpl: () => {
        order.push('ensure-install-id');
        return INSTALL_ID;
      },
      acquireLease: () => {
        order.push('acquire');
        return {
          ...fakeMaintenanceLease(),
          assertOwned: () => order.push('assert'),
          release: () => {
            order.push('release');
            return true;
          },
        };
      },
      runBuild: () => order.push('build'),
    });
    result.release();
    expect(order).toEqual(['stop', 'ensure-install-id', 'build', 'acquire', 'assert', 'assert', 'release']);
  });

  it('releases and rejects setup when ownership cannot be established after the private build', () => {
    const order: string[] = [];
    let checks = 0;
    expect(() =>
      prepareServiceBuild('/repo', {
        existsSync: (filePath) => filePath.endsWith('/control-cli.js'),
        runLifecycle: () => order.push('stop'),
        ensureInstallIdImpl: () => INSTALL_ID,
        acquireLease: () => ({
          ...fakeMaintenanceLease(),
          assertOwned: () => {
            checks += 1;
            order.push(`assert-${checks}`);
            throw new Error('ownership lost');
          },
          release: () => {
            order.push('release');
            return true;
          },
        }),
        runBuild: () => order.push('build'),
      }),
    ).toThrow(ServicePreparationError);
    expect(order).toEqual(['stop', 'build', 'assert-1', 'release']);
  });

  it('does not build when stopped-state verification fails', () => {
    const order: string[] = [];
    expect(() =>
      prepareServiceBuild('/repo', {
        existsSync: (filePath) => filePath.endsWith('/control-cli.js'),
        runLifecycle: () => {
          order.push('stop');
          throw new Error('not stopped');
        },
        runBuild: () => order.push('build'),
      }),
    ).toThrow(ServicePreparationError);
    expect(order).toEqual(['stop']);
  });

  it('uses the outgoing compiled control path before a service build', () => {
    const commands: Array<{ file: string; args: string[] }> = [];
    const result = stopHostBeforeServiceBuild('/repo', {
      existsSync: (filePath) => filePath === '/repo/dist/host-runtime/control-cli.js',
      runCommand: (file, args) => commands.push({ file, args }),
    });

    expect(result).toBe('stopped');
    expect(commands).toEqual([{ file: 'bash', args: ['/repo/stop.sh'] }]);
  });

  it('allows a fresh install with no outgoing dist build', () => {
    const commands: Array<{ file: string; args: string[] }> = [];
    const result = stopHostBeforeServiceBuild('/repo', {
      existsSync: () => false,
      runCommand: (file, args) => commands.push({ file, args }),
    });

    expect(result).toBe('fresh-install');
    expect(commands).toEqual([]);
  });

  it('runs the source cutover proof when an outgoing Host lacks the compiled controller', () => {
    const commands: Array<{ file: string; args: string[] }> = [];
    expect(
      stopHostBeforeServiceBuild('/repo', {
        existsSync: (filePath) => filePath === '/repo/dist/index.js',
        runCommand: (file, args) => commands.push({ file, args }),
      }),
    ).toBe('stopped');
    expect(commands).toEqual([{ file: 'bash', args: ['/repo/stop.sh'] }]);
  });

  it('starts only through start.sh', () => {
    const commands: Array<{ file: string; args: string[] }> = [];
    startHostThroughLifecycleScript('/repo', (file, args) => commands.push({ file, args }));
    expect(commands).toEqual([{ file: 'bash', args: ['/repo/start.sh'] }]);
  });

  it('propagates a start.sh failure', () => {
    expect(() =>
      startHostThroughLifecycleScript('/repo', () => {
        throw new Error('ready check failed');
      }),
    ).toThrow('ready check failed');
  });
});

describe('launchd setup lifecycle', () => {
  it('parks only this installation legacy LaunchAgent and retains disabled autostart', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinejay-service-legacy-'));
    const oldLabel = `com.nanoclaw.${INSTALL_ID}`;
    const launchDir = path.join(homeDir, 'Library', 'LaunchAgents');
    const oldPath = path.join(launchDir, `${oldLabel}.plist`);
    const foreignPath = path.join(launchDir, 'com.pinejay.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.plist');
    fs.mkdirSync(launchDir, { recursive: true });
    fs.writeFileSync(oldPath, 'owned legacy');
    fs.writeFileSync(foreignPath, 'foreign untouched');
    const previousForce = process.env.NANOCLAW_FORCE_AUTOSTART;
    delete process.env.NANOCLAW_FORCE_AUTOSTART;
    try {
      const start = vi.fn();
      setupLaunchd('/repo', '/node', homeDir, {
        installIdImpl: INSTALL_ID,
        discoverSupervisorsImpl: () => ({ ...noAdditionalSupervisors(), currentRootLaunchdDefinitionPaths: [oldPath] }),
        launchdReadPlistImpl: () =>
          launchdContract('/repo', '/node', homeDir)
            .replaceAll(LAUNCHD_LABEL, oldLabel)
            .replaceAll('/Pinejay/pinejay', '/NanoClaw/nanoclaw'),
        launchdReadJobImpl: () => null,
        startHostImpl: start,
        emitStatusImpl: () => {},
      });
      expect(start).toHaveBeenCalledOnce();
      expect(fs.existsSync(oldPath)).toBe(false);
      expect(fs.existsSync(path.join(launchDir, `${LAUNCHD_LABEL}.plist`))).toBe(false);
      expect(fs.readFileSync(foreignPath, 'utf8')).toBe('foreign untouched');
      expect(fs.readdirSync(path.join(launchDir, '_disabled-autostart-default'))).toEqual([
        expect.stringContaining(`${oldLabel}.plist`),
      ]);
    } finally {
      if (previousForce === undefined) delete process.env.NANOCLAW_FORCE_AUTOSTART;
      else process.env.NANOCLAW_FORCE_AUTOSTART = previousForce;
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('uses detached start on a fresh install unless autostart is explicitly enabled', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-service-default-detached-'));
    const plistPath = path.join(homeDir, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
    const previousForce = process.env.NANOCLAW_FORCE_AUTOSTART;
    delete process.env.NANOCLAW_FORCE_AUTOSTART;
    const statuses: Array<{ type: string; fields: Record<string, unknown> }> = [];
    let started = false;
    try {
      setupLaunchd('/repo', '/node', homeDir, {
        installIdImpl: INSTALL_ID,
        discoverSupervisorsImpl: noAdditionalSupervisors,
        launchdReadJobImpl: () => null,
        startHostImpl: () => {
          started = true;
          expect(fs.existsSync(plistPath)).toBe(false);
        },
        emitStatusImpl: (type, fields) => statuses.push({ type, fields }),
      });
      expect(started).toBe(true);
      expect(fs.existsSync(plistPath)).toBe(false);
      expect(statuses[0]).toMatchObject({
        type: 'SETUP_SERVICE',
        fields: { AUTOSTART_DISABLED: true, SERVICE_LOADED: false, STATUS: 'success' },
      });
    } finally {
      if (previousForce === undefined) delete process.env.NANOCLAW_FORCE_AUTOSTART;
      else process.env.NANOCLAW_FORCE_AUTOSTART = previousForce;
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('writes a LaunchAgent only with the explicit autostart override', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-service-force-autostart-'));
    const plistPath = path.join(homeDir, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
    const previousForce = process.env.NANOCLAW_FORCE_AUTOSTART;
    process.env.NANOCLAW_FORCE_AUTOSTART = '1';
    let started = false;
    try {
      setupLaunchd('/repo', '/node', homeDir, {
        installIdImpl: INSTALL_ID,
        discoverSupervisorsImpl: noAdditionalSupervisors,
        launchdReadJobImpl: () => null,
        launchdListImpl: () => LAUNCHD_LABEL,
        startHostImpl: () => {
          started = true;
          expect(fs.readFileSync(plistPath, 'utf8')).toContain(`<string>${LAUNCHD_LABEL}</string>`);
        },
      });
      expect(started).toBe(true);
      expect(fs.existsSync(plistPath)).toBe(true);
    } finally {
      if (previousForce === undefined) delete process.env.NANOCLAW_FORCE_AUTOSTART;
      else process.env.NANOCLAW_FORCE_AUTOSTART = previousForce;
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('does not start or write a plist when marker state is unreadable', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-service-marker-error-'));
    const operations: string[] = [];
    try {
      expect(() =>
        setupLaunchd('/repo', '/node', homeDir, {
          installIdImpl: INSTALL_ID,
          discoverSupervisorsImpl: noAdditionalSupervisors,
          launchdReadJobImpl: () => null,
          findAutostartMarkerImpl: () => {
            throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
          },
          startHostImpl: () => operations.push('start'),
        }),
      ).toThrow('permission denied');
      expect(operations).toEqual([]);
      expect(fs.existsSync(path.join(homeDir, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`))).toBe(false);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('reads marker policy before touching an already-loaded LaunchAgent', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-service-marker-before-bootout-'));
    const plistPath = path.join(homeDir, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
    const operations: string[] = [];
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(plistPath, 'owned active plist');
    try {
      expect(() =>
        setupLaunchd('/repo', '/node', homeDir, {
          installIdImpl: INSTALL_ID,
          discoverSupervisorsImpl: noAdditionalSupervisors,
          launchdReadPlistImpl: () => launchdContract('/repo', '/node', homeDir),
          launchdReadJobImpl: () => {
            operations.push('print');
            return launchdManagerContract('/repo', '/node', plistPath);
          },
          launchdRemoveJobImpl: () => operations.push('bootout'),
          findAutostartMarkerImpl: () => {
            throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
          },
          startHostImpl: () => operations.push('start'),
        }),
      ).toThrow('permission denied');
      expect(operations).toEqual([]);
      expect(fs.readFileSync(plistPath, 'utf8')).toBe('owned active plist');
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('parks a stale active plist and starts through nohup when autostart is disabled', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-service-disabled-'));
    const launchAgentsDir = path.join(homeDir, 'Library', 'LaunchAgents');
    const disabledDir = path.join(launchAgentsDir, '_disabled-test');
    const marker = path.join(disabledDir, 'com.nanoclaw.plist');
    const activePlist = path.join(launchAgentsDir, `${LAUNCHD_LABEL}.plist`);
    fs.mkdirSync(disabledDir, { recursive: true });
    fs.writeFileSync(marker, 'disabled');
    fs.writeFileSync(activePlist, 'stale active');

    const previousForce = process.env.NANOCLAW_FORCE_AUTOSTART;
    delete process.env.NANOCLAW_FORCE_AUTOSTART;
    const statuses: Array<{ type: string; fields: Record<string, unknown> }> = [];
    let started = false;
    try {
      setupLaunchd('/repo', '/node', homeDir, {
        installIdImpl: INSTALL_ID,
        discoverSupervisorsImpl: noAdditionalSupervisors,
        launchdReadPlistImpl: () => launchdContract('/repo', '/node', homeDir),
        launchdReadJobImpl: () => null,
        startHostImpl: () => {
          started = true;
          expect(fs.existsSync(activePlist)).toBe(false);
        },
        emitStatusImpl: (type, fields) => statuses.push({ type, fields }),
      });

      expect(started).toBe(true);
      expect(statuses).toHaveLength(1);
      expect(statuses[0]).toMatchObject({
        type: 'SETUP_SERVICE',
        fields: { AUTOSTART_DISABLED: true, SERVICE_LOADED: false, STATUS: 'success' },
      });
      expect(fs.readdirSync(disabledDir)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(new RegExp(`^${LAUNCHD_LABEL.replaceAll('.', '\\.')}\\.plist\\.setup-disabled-`)),
        ]),
      );
    } finally {
      if (previousForce === undefined) delete process.env.NANOCLAW_FORCE_AUTOSTART;
      else process.env.NANOCLAW_FORCE_AUTOSTART = previousForce;
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('does not emit success when start.sh fails', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-service-start-fail-'));
    const statuses: Array<{ type: string; fields: Record<string, unknown> }> = [];
    try {
      expect(() =>
        setupLaunchd('/repo', '/node', homeDir, {
          installIdImpl: INSTALL_ID,
          discoverSupervisorsImpl: noAdditionalSupervisors,
          launchdReadJobImpl: () => null,
          startHostImpl: () => {
            throw new Error('ready check failed');
          },
          emitStatusImpl: (type, fields) => statuses.push({ type, fields }),
        }),
      ).toThrow('ready check failed');
      expect(statuses).toEqual([]);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('does not overwrite an unloaded scoped plist owned by another checkout', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-service-foreign-plist-'));
    const plistPath = path.join(homeDir, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
    const foreign = '<plist>foreign checkout</plist>';
    const operations: string[] = [];
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(plistPath, foreign);
    try {
      expect(() =>
        setupLaunchd('/repo', '/node', homeDir, {
          installIdImpl: INSTALL_ID,
          discoverSupervisorsImpl: noAdditionalSupervisors,
          launchdReadPlistImpl: () => launchdContract('/foreign', '/node', homeDir),
          launchdReadJobImpl: (target) => {
            operations.push(`print:${target}`);
            return null;
          },
          launchdRemoveJobImpl: (target) => operations.push(`bootout:${target}`),
          startHostImpl: () => operations.push('start'),
        }),
      ).toThrow('exact NanoClaw executable and argv');
      expect(fs.readFileSync(plistPath, 'utf8')).toBe(foreign);
      expect(operations).toEqual([]);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('refuses to mutate a user LaunchAgent while this checkout has a system-scope definition', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-service-system-launchd-'));
    const operations: string[] = [];
    try {
      expect(() =>
        setupLaunchd('/repo', '/node', homeDir, {
          installIdImpl: INSTALL_ID,
          discoverSupervisorsImpl: () => ({
            ...noAdditionalSupervisors(),
            currentRootLaunchdDefinitionPaths: [`/Library/LaunchDaemons/${LAUNCHD_LABEL}.plist`],
          }),
          launchdReadJobImpl: () => {
            operations.push('print');
            return null;
          },
          startHostImpl: () => operations.push('start'),
        }),
      ).toThrow('outside the supported user LaunchAgent scope');
      expect(operations).toEqual([]);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('does not move an active legacy plist merely because a disabled marker exists', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-service-legacy-plist-'));
    const launchAgentsDir = path.join(homeDir, 'Library', 'LaunchAgents');
    const disabledDir = path.join(launchAgentsDir, '_disabled-test');
    const legacyPlist = path.join(launchAgentsDir, 'com.nanoclaw.plist');
    fs.mkdirSync(disabledDir, { recursive: true });
    fs.writeFileSync(path.join(disabledDir, 'com.nanoclaw.plist'), 'disabled marker');
    fs.writeFileSync(legacyPlist, 'foreign legacy');
    try {
      expect(() =>
        setupLaunchd('/repo', '/node', homeDir, {
          installIdImpl: INSTALL_ID,
          discoverSupervisorsImpl: noAdditionalSupervisors,
          launchdReadJobImpl: () => null,
          startHostImpl: () => {
            throw new Error('must not start');
          },
        }),
      ).toThrow('Legacy global LaunchAgent exists');
      expect(fs.readFileSync(legacyPlist, 'utf8')).toBe('foreign legacy');
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('removes a stopped cached job only after its checkout identity matches', () => {
    const operations: string[] = [];
    unloadOwnedLaunchdJobBeforeRewrite('/repo', '/node', '/home/user', INSTALL_ID, {
      readJob: (target) => {
        operations.push(`print:${target}`);
        if (target.endsWith('/com.nanoclaw')) return null;
        return launchdManagerContract('/repo', '/node', `/home/user/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`);
      },
      removeJob: (target) => operations.push(`bootout:${target}`),
    });

    expect(operations).toHaveLength(3);
    expect(operations[0]).toMatch(/^print:gui\/\d+\/com\.nanoclaw$/);
    expect(operations[1]).toBe(`print:gui/${process.getuid?.()}/${LAUNCHD_LABEL}`);
    expect(operations[2]).toBe(`bootout:gui/${process.getuid?.()}/${LAUNCHD_LABEL}`);
  });

  it('refuses to remove a cached job that belongs to another checkout', () => {
    let removed = false;
    expect(() =>
      unloadOwnedLaunchdJobBeforeRewrite('/repo', '/node', '/home/user', INSTALL_ID, {
        readJob: (target) =>
          target.endsWith('/com.nanoclaw')
            ? null
            : launchdManagerContract('/repo', '/node', `/home/user/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`, {
                projectRoot: '/other',
              }),
        removeJob: () => {
          removed = true;
        },
      }),
    ).toThrow('exact NanoClaw executable and argv');
    expect(removed).toBe(false);
  });

  it('refuses a cached job loaded from a foreign plist path before bootout', () => {
    let removed = false;
    expect(() =>
      unloadOwnedLaunchdJobBeforeRewrite('/repo', '/node', '/home/user', INSTALL_ID, {
        readJob: (target) =>
          target.endsWith('/com.nanoclaw')
            ? null
            : launchdManagerContract('/repo', '/node', `/home/user/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`, {
                definitionPath: `/foreign/${LAUNCHD_LABEL}.plist`,
              }),
        removeJob: () => {
          removed = true;
        },
      }),
    ).toThrow('unexpected definition path');
    expect(removed).toBe(false);
  });

  it('refuses to touch a loaded legacy global job', () => {
    let removed = false;
    expect(() =>
      unloadOwnedLaunchdJobBeforeRewrite('/repo', '/node', '/home/user', INSTALL_ID, {
        readJob: (target) => (target.endsWith('/com.nanoclaw') ? 'legacy loaded' : null),
        removeJob: () => {
          removed = true;
        },
      }),
    ).toThrow('Legacy global com.nanoclaw job is still loaded');
    expect(removed).toBe(false);
  });
});

describe('systemctl calls reach the user bus under sudo -u', () => {
  type Call = { file: string; args: string[]; env: NodeJS.ProcessEnv | undefined };
  function recordSystemctl(reply: (args: string[]) => string): Call[] {
    const calls: Call[] = [];
    vi.mocked(execFileSync).mockImplementation(((
      file: string,
      args: string[],
      options?: { env?: NodeJS.ProcessEnv },
    ) => {
      calls.push({ file, args, env: options?.env });
      return reply(args);
    }) as unknown as typeof execFileSync);
    return calls;
  }

  it('queries both managers with the user bus environment', () => {
    const calls = recordSystemctl(() => systemdManagerContract());
    try {
      const result = neutralizeStage4eSupervisorForRollback(
        {
          platform: 'linux',
          projectRoot: '/repo',
          nodePath: '/node',
          homeDir: '/nonexistent-home',
          installId: INSTALL_ID,
        },
        { discoverSupervisors: noAdditionalSupervisors, systemUnitDir: '/nonexistent-system' },
      );
      expect(result.kind).toBe('none');
    } finally {
      vi.mocked(execFileSync).mockRestore();
    }
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.file === 'systemctl' && call.env?.XDG_RUNTIME_DIR === '/run/user/993')).toBe(
      true,
    );
    expect(calls.some((call) => call.args[0] === '--user')).toBe(true);
  });

  it('runs disable and daemon-reload with the user bus environment', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-rollback-systemd-bus-'));
    const homeDir = path.join(temp, 'home');
    const unitPath = path.join(homeDir, '.config', 'systemd', 'user', SYSTEMD_UNIT_NAME);
    fs.mkdirSync(path.dirname(unitPath), { recursive: true });
    fs.writeFileSync(unitPath, systemdUnit('/node', '/repo', homeDir, false));
    const queryManager = (scope: 'user' | 'system', unitName: string): string =>
      scope === 'user' && unitName === SYSTEMD_UNIT_NAME && fs.existsSync(unitPath)
        ? systemdManagerContract({
            LoadState: 'loaded',
            FragmentPath: unitPath,
            ExecStart: '{ path = /node ; argv[] = { /node ; /repo/dist/index.js ; } ; }',
            WorkingDirectory: '/repo',
            Environment: `HOME=${homeDir} PATH=/usr/local/bin:/usr/bin:/bin:${homeDir}/.local/bin NANOCLAW_INSTALL_ID=${INSTALL_ID} NANOCLAW_SUPERVISOR_CONTRACT=stage4e-v2`,
            Restart: 'on-failure',
          })
        : systemdManagerContract();
    const calls = recordSystemctl((args) => (args[1] === 'show' ? 'ActiveState=inactive\nSubState=dead\n' : ''));
    try {
      neutralizeStage4eSupervisorForRollback(
        { platform: 'linux', projectRoot: '/repo', nodePath: '/node', homeDir, installId: INSTALL_ID },
        {
          discoverSupervisors: noAdditionalSupervisors,
          systemUnitDir: path.join(temp, 'system'),
          systemdQueryManager: queryManager,
        },
      );
    } finally {
      vi.mocked(execFileSync).mockRestore();
      fs.rmSync(temp, { recursive: true, force: true });
    }
    expect(calls.map((call) => call.args.join(' '))).toEqual([
      `--user show ${SYSTEMD_UNIT_NAME} --property=ActiveState --property=SubState`,
      `--user disable ${SYSTEMD_UNIT_NAME}`,
      '--user daemon-reload',
    ]);
    expect(calls.every((call) => call.env?.XDG_RUNTIME_DIR === '/run/user/993')).toBe(true);
  });
});
