import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  inspectLaunchdDefinition,
  inspectLaunchdManager,
  inspectSystemdDefinition,
  inspectSystemdManager,
  type ContractExpectation,
} from './supervisor-contract.js';

const INSTALL_ID = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';
const LABEL = `com.nanoclaw.${INSTALL_ID}`;
const UNIT = `nanoclaw-${INSTALL_ID}.service`;
const HOME = '/home/test';
const ROOT = '/repo with spaces';
const NODE = '/node with spaces/bin/node';
const ENTRY = `${ROOT}/dist/index.js`;
const PLIST = `${HOME}/Library/LaunchAgents/${LABEL}.plist`;
const UNIT_PATH = `${HOME}/.config/systemd/user/${UNIT}`;
const PATH_VALUE = `/usr/local/bin:/usr/bin:/bin:${HOME}/.local/bin`;

function expectation(definitionPath: string, labelOrUnit: string): ContractExpectation {
  return {
    definitionPaths: [definitionPath],
    installId: INSTALL_ID,
    labelOrUnit,
    projectRoot: ROOT,
    executable: NODE,
    homeDir: HOME,
    ...(labelOrUnit === UNIT ? { systemdScope: 'user' as const } : {}),
  };
}

function launchdDefinition(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    Label: LABEL,
    ProgramArguments: [NODE, ENTRY],
    WorkingDirectory: ROOT,
    RunAtLoad: true,
    KeepAlive: { SuccessfulExit: false },
    ExitTimeOut: 240,
    ThrottleInterval: 60,
    EnvironmentVariables: {
      HOME,
      PATH: PATH_VALUE,
      NANOCLAW_INSTALL_ID: INSTALL_ID,
      NANOCLAW_SUPERVISOR_CONTRACT: 'stage4e-v2',
    },
    StandardOutPath: `${HOME}/Library/Logs/NanoClaw/nanoclaw.log`,
    StandardErrorPath: `${HOME}/Library/Logs/NanoClaw/nanoclaw.error.log`,
    ...overrides,
  });
}

function launchdManager(
  overrides: {
    path?: string;
    program?: string;
    argv?: string[];
    environment?: Record<string, string>;
    semaphores?: string[];
    stdoutPath?: string;
    stderrPath?: string;
    minimumRuntime?: string;
    exitTimeout?: string;
    properties?: string;
    runInterval?: string;
    eventTriggers?: boolean;
    state?: string;
    pid?: string;
    lastExitCode?: string | null;
  } = {},
): string {
  const argv = overrides.argv ?? [NODE, ENTRY];
  const environment = {
    OSLogRateLimit: '64',
    HOME,
    PATH: PATH_VALUE,
    NANOCLAW_INSTALL_ID: INSTALL_ID,
    NANOCLAW_SUPERVISOR_CONTRACT: 'stage4e-v2',
    XPC_SERVICE_NAME: LABEL,
    ...overrides.environment,
  };
  return `gui/501/${LABEL} = {
path = ${overrides.path ?? PLIST}
program = ${overrides.program ?? NODE}
arguments = {
${argv.map((value) => `  ${value}`).join('\n')}
}
working directory = ${ROOT}
state = ${overrides.state ?? (overrides.pid === undefined ? 'not running' : 'running')}
${overrides.pid === undefined ? '' : `pid = ${overrides.pid}\n`}${overrides.lastExitCode === null ? '' : `last exit code = ${overrides.lastExitCode ?? '0'}\n`}stdout path = ${overrides.stdoutPath ?? `${HOME}/Library/Logs/NanoClaw/nanoclaw.log`}
stderr path = ${overrides.stderrPath ?? `${HOME}/Library/Logs/NanoClaw/nanoclaw.error.log`}
environment = {
${Object.entries(environment)
  .map(([key, value]) => `  ${key} => ${value}`)
  .join('\n')}
}
minimum runtime = ${overrides.minimumRuntime ?? '60'}
exit timeout = ${overrides.exitTimeout ?? '240'}
${overrides.runInterval === undefined ? '' : `run interval = ${overrides.runInterval}\n`}semaphores = {
${(overrides.semaphores ?? ['successful exit => 0']).map((value) => `  ${value}`).join('\n')}
}
${
  overrides.eventTriggers
    ? `event triggers = {
  com.apple.launchd.WatchPaths = {
    service = ${LABEL}
  }
}
`
    : ''
}properties = ${overrides.properties ?? 'keepalive | runatload'}
}
`;
}

function systemdDefinition(extraService = ''): string {
  return `[Unit]
Description=NanoClaw Personal Assistant
After=network.target

[Service]
Type=simple
ExecStart="${NODE}" "${ENTRY}"
WorkingDirectory="${ROOT}"
Restart=on-failure
RestartSec=5
KillMode=process
Environment="HOME=${HOME}"
Environment="PATH=${PATH_VALUE}"
Environment="NANOCLAW_INSTALL_ID=${INSTALL_ID}"
Environment="NANOCLAW_SUPERVISOR_CONTRACT=stage4e-v2"
StandardOutput="append:${ROOT}/logs/nanoclaw.log"
StandardError="append:${ROOT}/logs/nanoclaw.error.log"
${extraService}
[Install]
WantedBy=default.target
`;
}

const EMPTY_SYSTEMD_MANAGER_PROPERTIES = {
  DropInPaths: '',
  ExecStartPre: '',
  ExecStartPost: '',
  ExecStop: '',
  ExecStopPost: '',
  ExecReload: '',
  EnvironmentFiles: '',
  StandardOutput: 'append',
  StandardError: 'append',
  NeedDaemonReload: 'no',
  RestartForceExitStatus: '[]',
  RestartPreventExitStatus: '[]',
  SuccessExitStatus: '[]',
};

function systemdManager(execStart: string, overrides: Record<string, string> = {}): string {
  return `${Object.entries({
    LoadState: 'loaded',
    ActiveState: 'inactive',
    SubState: 'dead',
    MainPID: '0',
    Job: '',
    FragmentPath: UNIT_PATH,
    ...EMPTY_SYSTEMD_MANAGER_PROPERTIES,
    ExecStart: execStart,
    WorkingDirectory: ROOT,
    Environment: `HOME=${HOME} PATH=${PATH_VALUE} NANOCLAW_INSTALL_ID=${INSTALL_ID} NANOCLAW_SUPERVISOR_CONTRACT=stage4e-v2`,
    Restart: 'on-failure',
    RestartUSec: '5s',
    Type: 'simple',
    KillMode: 'process',
    ...overrides,
  })
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')}\n`;
}

function absentSystemdManager(overrides: Record<string, string> = {}): string {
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
    StandardOutput: 'inherit',
    StandardError: 'inherit',
    NeedDaemonReload: 'no',
    Restart: 'no',
    RestartUSec: '100ms',
    RestartForceExitStatus: '[]',
    RestartPreventExitStatus: '[]',
    SuccessExitStatus: '[]',
    Type: '',
    KillMode: 'control-group',
    ...overrides,
  })
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')}\n`;
}

const compactExecStart = `{ path="${NODE}" ; argv[]="${NODE}" "${ENTRY}" ; ignore_errors=no ; }`;
const bracedExecStart = `{ path = "${NODE}" ; argv[] = { "${NODE}" ; "${ENTRY}" ; } ; ignore_errors = no ; }`;

describe('centralized launchd supervisor contract', () => {
  it('requires Pinejay log paths for a new label and keeps legacy log paths for old labels', () => {
    const label = `com.pinejay.${INSTALL_ID}`;
    const plist = PLIST.replace(LABEL, label);
    const expected = expectation(plist, label);
    const rewrite = (value: string) =>
      value.replaceAll(LABEL, label).replaceAll('/NanoClaw/nanoclaw', '/Pinejay/pinejay');
    const definition = inspectLaunchdDefinition(rewrite(launchdDefinition()), plist, expected);
    expect(definition.stdoutPath).toBe(`${HOME}/Library/Logs/Pinejay/pinejay.log`);
    expect(inspectLaunchdManager(rewrite(launchdManager()), expected, definition).stdoutPath).toBe(
      definition.stdoutPath,
    );
    expect(() => inspectLaunchdDefinition(launchdDefinition().replaceAll(LABEL, label), plist, expected)).toThrow(
      'exact launchd log paths',
    );
    expect(inspectLaunchdDefinition(launchdDefinition(), PLIST, expectation(PLIST, LABEL)).stdoutPath).toBe(
      `${HOME}/Library/Logs/NanoClaw/nanoclaw.log`,
    );
  });

  it('accepts only the complete on-disk definition and manager representation', () => {
    const definition = inspectLaunchdDefinition(launchdDefinition(), PLIST, expectation(PLIST, LABEL));
    expect(inspectLaunchdManager(launchdManager(), expectation(PLIST, LABEL), definition)).toMatchObject({
      argv: [NODE, ENTRY],
      state: 'not running',
      lastExitCode: 0,
      quiescent: true,
    });
    expect(inspectLaunchdManager(launchdManager({ pid: '4242' }), expectation(PLIST, LABEL)).mainPid).toBe(4242);
  });

  it('treats PID-zero launchd throttle state as non-quiescent until a successful exit is visible', () => {
    expect(inspectLaunchdManager(launchdManager({ lastExitCode: '7' }), expectation(PLIST, LABEL))).toMatchObject({
      mainPid: null,
      lastExitCode: 7,
      quiescent: false,
    });
    expect(inspectLaunchdManager(launchdManager({ lastExitCode: null }), expectation(PLIST, LABEL))).toMatchObject({
      mainPid: null,
      lastExitCode: null,
      quiescent: false,
    });
    expect(
      inspectLaunchdManager(launchdManager({ lastExitCode: '(never exited)' }), expectation(PLIST, LABEL)),
    ).toMatchObject({ mainPid: null, lastExitCode: null, quiescent: false });
  });

  it('retains a signal-shaped launchd last exit as non-quiescent', () => {
    expect(inspectLaunchdManager(launchdManager({ lastExitCode: '-15' }), expectation(PLIST, LABEL))).toMatchObject({
      mainPid: null,
      lastExitCode: -15,
      quiescent: false,
    });
  });

  it('rejects malformed launchd last-exit state', () => {
    expect(() =>
      inspectLaunchdManager(launchdManager({ lastExitCode: 'not-an-exit-code' }), expectation(PLIST, LABEL)),
    ).toThrow('invalid last exit code');
  });

  it.each(['0', '-1', 'not-a-pid'])('rejects an invalid launchd running pid %s', (pid) => {
    expect(() => inspectLaunchdManager(launchdManager({ pid }), expectation(PLIST, LABEL))).toThrow(
      'invalid running pid',
    );
  });

  it.each([
    ['running without a pid', { state: 'running' }],
    ['not running with a pid', { state: 'not running', pid: '4242' }],
    ['an unknown state', { state: 'waiting' }],
  ])('rejects launchd %s', (_description, override) => {
    expect(() => inspectLaunchdManager(launchdManager(override), expectation(PLIST, LABEL))).toThrow(
      'contradictory state',
    );
  });

  it.each([
    ['a Program key', { Program: NODE }],
    ['a third argument', { ProgramArguments: [NODE, ENTRY, '--extra'] }],
    ['an extra KeepAlive condition', { KeepAlive: { SuccessfulExit: false, NetworkState: true } }],
    ['restart after success', { KeepAlive: { SuccessfulExit: true } }],
    ['StartInterval', { StartInterval: 1 }],
    ['WatchPaths', { WatchPaths: ['/tmp'] }],
    ['QueueDirectories', { QueueDirectories: ['/tmp'] }],
    ['the wrong RunAtLoad', { RunAtLoad: false }],
    ['the wrong ExitTimeOut', { ExitTimeOut: 30 }],
    ['the wrong ThrottleInterval', { ThrottleInterval: 10 }],
    ['the wrong stdout path', { StandardOutPath: '/tmp/nanoclaw.log' }],
    [
      'the previous contract version',
      {
        EnvironmentVariables: {
          HOME,
          PATH: PATH_VALUE,
          NANOCLAW_INSTALL_ID: INSTALL_ID,
          NANOCLAW_SUPERVISOR_CONTRACT: 'stage4e-v1',
        },
      },
    ],
    [
      'an extra environment variable',
      {
        EnvironmentVariables: {
          HOME,
          PATH: PATH_VALUE,
          NANOCLAW_INSTALL_ID: INSTALL_ID,
          NANOCLAW_SUPERVISOR_CONTRACT: 'stage4e-v2',
          NODE_OPTIONS: '--require=/tmp/injected.js',
        },
      },
    ],
  ])('rejects a LaunchAgent definition with %s', (_description, override) => {
    expect(() => inspectLaunchdDefinition(launchdDefinition(override), PLIST, expectation(PLIST, LABEL))).toThrow();
  });

  it.each([
    ['a foreign source path', { path: `/foreign/${LABEL}.plist` }],
    ['a wrong manager program', { program: '/other/node' }],
    ['an extra argument', { argv: [NODE, ENTRY, '--extra'] }],
    ['no restart semaphore', { semaphores: [] }],
    ['restart after successful exit', { semaphores: ['successful exit => 1'] }],
    ['an extra restart semaphore', { semaphores: ['successful exit => 0', 'network state => 1'] }],
    ['a run interval', { runInterval: '1 seconds' }],
    ['an event trigger', { eventTriggers: true }],
    ['an extra effective environment variable', { environment: { NODE_OPTIONS: '--require=/tmp/injected.js' } }],
    ['the wrong minimum runtime', { minimumRuntime: '10' }],
    ['the wrong exit timeout', { exitTimeout: '30' }],
    ['no runatload property', { properties: 'keepalive' }],
  ])('rejects launchd manager state with %s', (_description, override) => {
    expect(() => inspectLaunchdManager(launchdManager(override), expectation(PLIST, LABEL))).toThrow();
  });

  it.each(['sockets', 'mach services', 'endpoints'])(
    'rejects a production launchctl print description with the %s activation block',
    (blockName) => {
      const manager = launchdManager().replace(
        'properties = keepalive | runatload',
        `${blockName} = {\n  listener = {\n    active = 1\n  }\n}\nproperties = keepalive | runatload`,
      );
      expect(() => inspectLaunchdManager(manager, expectation(PLIST, LABEL))).toThrow(
        'unsupported top-level manager block',
      );
    },
  );

  it('rejects an unknown launchctl top-level scalar', () => {
    const manager = launchdManager().replace(`path = ${PLIST}`, `mystery activation = 1\npath = ${PLIST}`);
    expect(() => inspectLaunchdManager(manager, expectation(PLIST, LABEL))).toThrow(
      'unsupported top-level manager scalar',
    );
  });

  it('allows explicitly modelled launchctl process-accounting scalars', () => {
    const manager = launchdManager().replace(
      `path = ${PLIST}`,
      `active count = 0\ntype = LaunchAgent\ndomain = gui/501 [100020]\nasid = 100020\nbase minimum runtime = 60\nruns = 3\nforks = 0\nexecs = 3\ninitialized = 1\ntrampolined = 1\nstarted suspended = 0\nproxy started suspended = 0\nchecked allocations = 0 (queried = 1)\nchecked allocations reason = no host\nchecked allocations flags = 0x0\nspawn type = daemon (3)\njetsam priority = 40\njetsam memory limit (active) = (unlimited)\njetsam memory limit (inactive) = (unlimited)\njetsamproperties category = daemon\njetsam thread limit = 32\ncpumon = default\njob state = exited\nsanitizer flags = 0x0\npath = ${PLIST}`,
    );
    expect(inspectLaunchdManager(manager, expectation(PLIST, LABEL))).toMatchObject({ quiescent: true });
  });

  it('rejects manager state that disagrees with the on-disk command', () => {
    const definition = inspectLaunchdDefinition(launchdDefinition(), PLIST, {
      ...expectation(PLIST, LABEL),
      executable: undefined,
    });
    expect(() =>
      inspectLaunchdManager(
        launchdManager({ program: '/other/node', argv: ['/other/node', ENTRY] }),
        { ...expectation(PLIST, LABEL), executable: undefined },
        definition,
      ),
    ).toThrow('does not match its on-disk');
  });
});

describe('centralized systemd supervisor contract', () => {
  it('accepts a resolvable executable alias but rejects different or missing targets', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-node-contract-'));
    try {
      const binary = path.join(dir, 'node-real');
      const alias = path.join(dir, 'node-link');
      const other = path.join(dir, 'other-node');
      fs.writeFileSync(binary, 'node');
      fs.writeFileSync(other, 'other');
      fs.symlinkSync(binary, alias);
      const expected = { ...expectation(UNIT_PATH, UNIT), executable: binary };
      const unit = systemdDefinition().replaceAll(NODE, alias);
      const manager = systemdManager(compactExecStart.replaceAll(NODE, alias));
      const definition = inspectSystemdDefinition(unit, UNIT_PATH, expected);
      expect(inspectSystemdManager(manager, expected, definition)?.executable).toBe(alias);
      for (const executable of [other, path.join(dir, 'missing'), path.relative(process.cwd(), binary)]) {
        expect(() => inspectSystemdDefinition(unit, UNIT_PATH, { ...expected, executable })).toThrow(
          'exact NanoClaw executable and argv',
        );
      }
      fs.unlinkSync(binary);
      expect(() => inspectSystemdDefinition(unit, UNIT_PATH, expected)).toThrow('exact NanoClaw executable and argv');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts an exact unit and both known manager ExecStart formats', () => {
    const definition = inspectSystemdDefinition(systemdDefinition(), UNIT_PATH, expectation(UNIT_PATH, UNIT));
    expect(
      inspectSystemdManager(systemdManager(compactExecStart), expectation(UNIT_PATH, UNIT), definition)?.argv,
    ).toEqual([NODE, ENTRY]);
    expect(
      inspectSystemdManager(systemdManager(bracedExecStart), expectation(UNIT_PATH, UNIT), definition)?.argv,
    ).toEqual([NODE, ENTRY]);
    expect(
      inspectSystemdManager(
        systemdManager(compactExecStart, { MainPID: '5252', ActiveState: 'active', SubState: 'running' }),
        expectation(UNIT_PATH, UNIT),
      )?.mainPid,
    ).toBe(5252);
  });

  it('maps MainPID=0 to not running and rejects a positive PID on an inactive unit', () => {
    expect(inspectSystemdManager(systemdManager(compactExecStart), expectation(UNIT_PATH, UNIT))).toMatchObject({
      mainPid: null,
      activeState: 'inactive',
      subState: 'dead',
      quiescent: true,
    });
    expect(() =>
      inspectSystemdManager(
        systemdManager(compactExecStart, { MainPID: '5252', ActiveState: 'inactive', SubState: 'dead' }),
        expectation(UNIT_PATH, UNIT),
      ),
    ).toThrow('while state=inactive/dead');
  });

  it('retains PID-zero auto-restart states as non-quiescent manager evidence', () => {
    expect(
      inspectSystemdManager(
        systemdManager(compactExecStart, {
          ActiveState: 'activating',
          SubState: 'auto-restart-queued',
          MainPID: '0',
        }),
        expectation(UNIT_PATH, UNIT),
      ),
    ).toMatchObject({
      mainPid: null,
      activeState: 'activating',
      subState: 'auto-restart-queued',
      quiescent: false,
    });
  });

  it('retains the official systemd Job property as queued manager work even when state is inactive/dead', () => {
    const queued = systemdManager(compactExecStart, { Job: '812' });
    expect(inspectSystemdManager(queued, expectation(UNIT_PATH, UNIT))).toMatchObject({
      jobId: 812,
      mainPid: null,
      activeState: 'inactive',
      subState: 'dead',
      quiescent: false,
    });
  });

  it.each(['0', '01', '-1', '4294967296', '1 2'])('rejects a non-official systemd Job rendering %j', (job) => {
    expect(() =>
      inspectSystemdManager(systemdManager(compactExecStart, { Job: job }), expectation(UNIT_PATH, UNIT)),
    ).toThrow(/invalid Job|unsafe Job/);
  });

  it.each([
    ['inactive/running', { ActiveState: 'inactive', SubState: 'running', MainPID: '0' }],
    ['active/dead', { ActiveState: 'active', SubState: 'dead', MainPID: '5252' }],
    ['active/running without a PID', { ActiveState: 'active', SubState: 'running', MainPID: '0' }],
    ['Type=simple active/exited', { ActiveState: 'active', SubState: 'exited', MainPID: '0' }],
  ])('rejects contradictory systemd state %s', (_description, overrides) => {
    expect(() =>
      inspectSystemdManager(systemdManager(compactExecStart, overrides), expectation(UNIT_PATH, UNIT)),
    ).toThrow();
  });

  it.each([
    ['active', { ActiveState: 'active', SubState: 'running', MainPID: '4242' }],
    ['a nonzero PID', { MainPID: '4242' }],
    ['a queued Job', { Job: '812' }],
    ['a FragmentPath', { FragmentPath: UNIT_PATH }],
    ['daemon reload pending', { NeedDaemonReload: 'yes' }],
    ['cached stdout mode', { StandardOutput: 'append' }],
    ['cached stderr mode', { StandardError: 'append' }],
    ['restart policy', { Restart: 'on-failure' }],
    ['restart delay', { RestartUSec: '5s' }],
    ['service type', { Type: 'simple' }],
    ['kill mode', { KillMode: 'process' }],
  ])('rejects contradictory not-found manager state with %s', (_description, overrides) => {
    expect(() => inspectSystemdManager(absentSystemdManager(overrides), expectation(UNIT_PATH, UNIT))).toThrow();
  });

  it('accepts only the complete official absent-unit defaults', () => {
    expect(inspectSystemdManager(absentSystemdManager(), expectation(UNIT_PATH, UNIT))).toBeNull();
  });

  it.each([
    ['ExecStartPre', 'ExecStartPre=/tmp/pre\n'],
    ['ExecStartPost', 'ExecStartPost=/tmp/post\n'],
    ['ExecStop', 'ExecStop=/tmp/stop\n'],
    ['ExecStopPost', 'ExecStopPost=/tmp/stop-post\n'],
    ['ExecReload', 'ExecReload=/tmp/reload\n'],
    ['EnvironmentFile', 'EnvironmentFile=/tmp/override.env\n'],
    ['RestartForceExitStatus', 'RestartForceExitStatus=0\n'],
    ['RestartPreventExitStatus', 'RestartPreventExitStatus=1\n'],
    ['SuccessExitStatus', 'SuccessExitStatus=1\n'],
    ['an extra environment', 'Environment="NODE_OPTIONS=--require=/tmp/injected.js"\n'],
  ])('rejects a systemd definition with %s', (_description, extra) => {
    expect(() => inspectSystemdDefinition(systemdDefinition(extra), UNIT_PATH, expectation(UNIT_PATH, UNIT))).toThrow();
  });

  it('rejects a systemd definition whose append log path differs from the checkout contract', () => {
    const wrongLogs = systemdDefinition().replace(
      `StandardOutput="append:${ROOT}/logs/nanoclaw.log"`,
      'StandardOutput="append:/tmp/nanoclaw.log"',
    );
    expect(() => inspectSystemdDefinition(wrongLogs, UNIT_PATH, expectation(UNIT_PATH, UNIT))).toThrow(
      'does not match the exact crash-only service contract',
    );
  });

  it.each([
    ['a foreign FragmentPath', compactExecStart, { FragmentPath: `/foreign/${UNIT}` }],
    ['a wrong command path', `{ path=/other/node ; argv[]=/other/node "${ENTRY}" ; }`, {}],
    ['a missing argv0', `{ path="${NODE}" ; argv[]="${ENTRY}" ; }`, {}],
    ['an extra argument', `{ path="${NODE}" ; argv[]="${NODE}" "${ENTRY}" --extra ; }`, {}],
    ['two commands', `${compactExecStart} ${compactExecStart}`, {}],
    ['an unknown representation', `[ "${NODE}", "${ENTRY}" ]`, {}],
    ['an unknown ExecStart field', `{ path="${NODE}" ; argv[]="${NODE}" "${ENTRY}" ; surprise=yes ; }`, {}],
    ['a non-loaded LoadState', compactExecStart, { LoadState: 'error' }],
    ['an unknown ActiveState', compactExecStart, { ActiveState: 'surprising' }],
    ['an unknown SubState', compactExecStart, { SubState: 'surprising' }],
    ['a malformed MainPID', compactExecStart, { MainPID: '12x' }],
    ['active without MainPID', compactExecStart, { ActiveState: 'active', SubState: 'running' }],
    ['not-found with effective cached fields', compactExecStart, { LoadState: 'not-found' }],
    ['a drop-in', compactExecStart, { DropInPaths: '/etc/systemd/system/nanoclaw.d/override.conf' }],
    ['ExecStartPre', compactExecStart, { ExecStartPre: '{ path=/tmp/pre ; argv[]=/tmp/pre ; }' }],
    ['ExecStartPost', compactExecStart, { ExecStartPost: '{ path=/tmp/post ; argv[]=/tmp/post ; }' }],
    ['ExecStop', compactExecStart, { ExecStop: '{ path=/tmp/stop ; argv[]=/tmp/stop ; }' }],
    ['ExecStopPost', compactExecStart, { ExecStopPost: '{ path=/tmp/post ; argv[]=/tmp/post ; }' }],
    ['ExecReload', compactExecStart, { ExecReload: '{ path=/tmp/reload ; argv[]=/tmp/reload ; }' }],
    ['an EnvironmentFile', compactExecStart, { EnvironmentFiles: '/tmp/override.env (ignore_errors=no)' }],
    ['RestartForceExitStatus', compactExecStart, { RestartForceExitStatus: '[0]' }],
    ['RestartPreventExitStatus', compactExecStart, { RestartPreventExitStatus: '[1]' }],
    ['SuccessExitStatus', compactExecStart, { SuccessExitStatus: '[1]' }],
    ['a non-append stdout mode', compactExecStart, { StandardOutput: 'journal' }],
    ['a non-append stderr mode', compactExecStart, { StandardError: 'inherit' }],
    ['a pending daemon reload', compactExecStart, { NeedDaemonReload: 'yes' }],
    [
      'an extra environment',
      compactExecStart,
      {
        Environment: `HOME=${HOME} PATH=${PATH_VALUE} NANOCLAW_INSTALL_ID=${INSTALL_ID} NANOCLAW_SUPERVISOR_CONTRACT=stage4e-v2 NODE_OPTIONS=bad`,
      },
    ],
  ])('rejects systemd manager state with %s', (_description, execStart, overrides) => {
    expect(() => inspectSystemdManager(systemdManager(execStart, overrides), expectation(UNIT_PATH, UNIT))).toThrow();
  });

  it('reads optional properties systemd omits when the unit does not set them', () => {
    const withOmissions = systemdManager(compactExecStart)
      .split('\n')
      .filter((line) => !/^(ExecStartPre|ExecStartPost|ExecStop|ExecStopPost|ExecReload|EnvironmentFiles)=/.test(line))
      .join('\n');
    expect(inspectSystemdManager(withOmissions, expectation(UNIT_PATH, UNIT))).toMatchObject({
      activeState: 'inactive',
      quiescent: true,
    });
  });

  it('still rejects a response missing a mandatory property', () => {
    const withoutLoadState = systemdManager(compactExecStart)
      .split('\n')
      .filter((line) => !line.startsWith('LoadState='))
      .join('\n');
    expect(() => inspectSystemdManager(withoutLoadState, expectation(UNIT_PATH, UNIT))).toThrow('omitted LoadState');
  });

  it('rejects unknown systemctl show properties', () => {
    expect(() =>
      inspectSystemdManager(`${systemdManager(compactExecStart)}Unexpected=value\n`, expectation(UNIT_PATH, UNIT)),
    ).toThrow('unknown systemd property');
  });

  it('rejects manager state that disagrees with the on-disk systemd command', () => {
    const looseExpectation = { ...expectation(UNIT_PATH, UNIT), executable: undefined };
    const definition = inspectSystemdDefinition(systemdDefinition(), UNIT_PATH, looseExpectation);
    const otherCommand = `{ path=/other/node ; argv[]=/other/node "${ENTRY}" ; ignore_errors=no ; }`;
    expect(() => inspectSystemdManager(systemdManager(otherCommand), looseExpectation, definition)).toThrow(
      'does not match its on-disk',
    );
  });
});
