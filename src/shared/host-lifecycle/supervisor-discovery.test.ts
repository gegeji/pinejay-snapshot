import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  discoverProjectSupervisorNames,
  launchdLabelForInstall,
  type SupervisorDiscoveryCommandResult,
} from './supervisor-discovery.js';

const CURRENT = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';
const OLD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FOREIGN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function result(stdout = ''): SupervisorDiscoveryCommandResult {
  return { status: 0, stdout, stderr: '' };
}

function launchdDomain(domain: string, labels: string[] = []): string {
  return `${domain} = {
service count = ${labels.length}
services = {
${labels.map((label) => `0 - ${label}`).join('\n')}
}
}
`;
}

function launchdPlist(label: string, installId: string, root: string) {
  const logs = label.startsWith('com.pinejay.')
    ? '/home/test/Library/Logs/Pinejay/pinejay'
    : '/home/test/Library/Logs/NanoClaw/nanoclaw';
  return JSON.stringify({
    Label: label,
    ProgramArguments: ['/node', path.join(root, 'dist', 'index.js')],
    WorkingDirectory: root,
    RunAtLoad: true,
    KeepAlive: { SuccessfulExit: false },
    ExitTimeOut: 240,
    ThrottleInterval: 60,
    EnvironmentVariables: {
      HOME: '/home/test',
      PATH: '/usr/local/bin:/usr/bin:/bin:/home/test/.local/bin',
      NANOCLAW_INSTALL_ID: installId,
      NANOCLAW_SUPERVISOR_CONTRACT: 'stage4e-v2',
    },
    StandardOutPath: `${logs}.log`,
    StandardErrorPath: `${logs}.error.log`,
  });
}

function launchdJob(
  installId: string,
  root: string,
  definitionPath = `/home/test/Library/LaunchAgents/com.nanoclaw.${installId}.plist`,
  pid?: number,
  lastExitCode = 0,
) {
  return `gui/501/com.nanoclaw.${installId} = {
path = ${definitionPath}
program = /node
arguments = {
  /node
  ${root}/dist/index.js
}
working directory = ${root}
state = ${pid === undefined ? 'not running' : 'running'}
${pid === undefined ? '' : `pid = ${pid}\n`}last exit code = ${lastExitCode}
stdout path = /home/test/Library/Logs/NanoClaw/nanoclaw.log
stderr path = /home/test/Library/Logs/NanoClaw/nanoclaw.error.log
environment = {
  OSLogRateLimit => 64
  HOME => /home/test
  PATH => /usr/local/bin:/usr/bin:/bin:/home/test/.local/bin
  NANOCLAW_INSTALL_ID => ${installId}
  NANOCLAW_SUPERVISOR_CONTRACT => stage4e-v2
  XPC_SERVICE_NAME => com.nanoclaw.${installId}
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

function systemdUnit(installId: string, root: string, scope: 'user' | 'system' = 'user') {
  return `[Unit]
Description=NanoClaw Personal Assistant
After=network.target

[Service]
Type=simple
ExecStart=/node ${root}/dist/index.js
WorkingDirectory=${root}
Restart=on-failure
RestartSec=5
KillMode=process
Environment=HOME=/home/test
Environment=PATH=/usr/local/bin:/usr/bin:/bin:/home/test/.local/bin
Environment=NANOCLAW_INSTALL_ID=${installId}
Environment=NANOCLAW_SUPERVISOR_CONTRACT=stage4e-v2
StandardOutput=append:${root}/logs/nanoclaw.log
StandardError=append:${root}/logs/nanoclaw.error.log

[Install]
WantedBy=${scope === 'system' ? 'multi-user.target' : 'default.target'}
`;
}

function absentSystemdManager() {
  return `LoadState=not-found
ActiveState=inactive
SubState=dead
MainPID=0
Job=
FragmentPath=
DropInPaths=
ExecStart={ }
ExecStartPre={ }
ExecStartPost={ }
ExecStop={ }
ExecStopPost={ }
ExecReload={ }
WorkingDirectory=
Environment=
EnvironmentFiles=
StandardOutput=inherit
StandardError=inherit
NeedDaemonReload=no
Restart=no
RestartUSec=100ms
RestartForceExitStatus=[]
RestartPreventExitStatus=[]
SuccessExitStatus=[]
Type=
KillMode=control-group
`;
}

function loadedSystemdManager(
  installId: string,
  root: string,
  fragmentPath = `/home/test/.config/systemd/user/nanoclaw-${installId}.service`,
  mainPid = 0,
  activeState = mainPid > 0 ? 'active' : 'inactive',
  subState = mainPid > 0 ? 'running' : 'dead',
  jobId: number | null = null,
) {
  return `LoadState=loaded
ActiveState=${activeState}
SubState=${subState}
MainPID=${mainPid}
Job=${jobId ?? ''}
FragmentPath=${fragmentPath}
DropInPaths=
ExecStart={ path=/node ; argv[]=/node ${root}/dist/index.js ; }
ExecStartPre={ }
ExecStartPost={ }
ExecStop={ }
ExecStopPost={ }
ExecReload={ }
WorkingDirectory=${root}
Environment=HOME=/home/test PATH=/usr/local/bin:/usr/bin:/bin:/home/test/.local/bin NANOCLAW_INSTALL_ID=${installId} NANOCLAW_SUPERVISOR_CONTRACT=stage4e-v2
EnvironmentFiles=
StandardOutput=append
StandardError=append
NeedDaemonReload=no
Restart=on-failure
RestartUSec=5s
RestartForceExitStatus=[]
RestartPreventExitStatus=[]
SuccessExitStatus=[]
Type=simple
KillMode=process
`;
}

describe('NanoClaw supervisor discovery', () => {
  it.each(['pinejay', 'nanoclaw'])('recognizes the current %s label and excludes another installation', (brand) => {
    const label = `com.${brand}.${CURRENT}`;
    const foreign = `com.pinejay.${FOREIGN}`;
    const found = discoverProjectSupervisorNames(
      { platform: 'macos', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
      {
        uid: 501,
        realpath: path.resolve,
        readDir: (directory) =>
          directory === '/home/test/Library/LaunchAgents' ? [`${label}.plist`, `${foreign}.plist`] : [],
        run: (command, args) =>
          command === 'launchctl'
            ? result(launchdDomain(args[1]!))
            : result(
                args.at(-1)!.includes(FOREIGN)
                  ? launchdPlist(foreign, FOREIGN, '/other')
                  : launchdPlist(label, CURRENT, '/repo'),
              ),
      },
    );
    expect(launchdLabelForInstall(CURRENT, found)).toBe(label);
    expect(found.additionalLaunchdLabels).toEqual([]);
    expect(found.currentRootLaunchdDefinitionPaths).toEqual([`/home/test/Library/LaunchAgents/${label}.plist`]);
    expect(found.launchdLabels).not.toContain(foreign);
  });

  it('rejects new and legacy labels for the same installation before permitting any mutation', () => {
    expect(() =>
      discoverProjectSupervisorNames(
        { platform: 'macos', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
        {
          uid: 501,
          realpath: path.resolve,
          readDir: (directory) =>
            directory === '/home/test/Library/LaunchAgents' ? [`com.pinejay.${CURRENT}.plist`] : [],
          run: (_command, args) =>
            result(launchdDomain(args[1]!, args[1] === 'gui/501' ? [`com.nanoclaw.${CURRENT}`] : [])),
        },
      ),
    ).toThrow('Both Pinejay and legacy launchd supervisors');
  });

  it('defaults a new Mac installation to Pinejay and keeps non-Mac label discovery unchanged', () => {
    expect(launchdLabelForInstall(CURRENT)).toBe(`com.pinejay.${CURRENT}`);
    expect(
      discoverProjectSupervisorNames({
        platform: 'other',
        projectRoot: '/repo',
        homeDir: '/home/test',
        installId: CURRENT,
      }).launchdLabels,
    ).toEqual(['com.nanoclaw', `com.nanoclaw.${CURRENT}`]);
  });

  it('finds an old UUID LaunchAgent for this checkout and proves a valid foreign checkout is unrelated', () => {
    const homeDir = '/home/test';
    const launchAgents = path.join(homeDir, 'Library', 'LaunchAgents');
    const oldLabel = `com.nanoclaw.${OLD}`;
    const foreignLabel = `com.nanoclaw.${FOREIGN}`;
    const found = discoverProjectSupervisorNames(
      { platform: 'macos', projectRoot: '/repo', homeDir, installId: CURRENT },
      {
        uid: 501,
        realpath: path.resolve,
        readDir: (directory) => (directory === launchAgents ? [`${oldLabel}.plist`, `${foreignLabel}.plist`] : []),
        run: (command, args) => {
          if (command === 'launchctl' && args[0] === 'print' && args.length === 2) {
            return result(launchdDomain(args[1]!));
          }
          if (command === 'plutil') {
            const filePath = args.at(-1)!;
            return filePath.includes(OLD)
              ? result(launchdPlist(oldLabel, OLD, '/repo'))
              : result(launchdPlist(foreignLabel, FOREIGN, '/other'));
          }
          throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
        },
      },
    );

    expect(found.additionalLaunchdLabels).toEqual([oldLabel]);
    expect(found.launchdLabels).toEqual(expect.arrayContaining(['com.nanoclaw', `com.pinejay.${CURRENT}`, oldLabel]));
    expect(found.launchdLabels).not.toContain(foreignLabel);
  });

  it('fails closed when a same-prefix LaunchAgent cannot be proved foreign', () => {
    const homeDir = '/home/test';
    const launchAgents = path.join(homeDir, 'Library', 'LaunchAgents');
    expect(() =>
      discoverProjectSupervisorNames(
        { platform: 'macos', projectRoot: '/repo', homeDir, installId: CURRENT },
        {
          realpath: path.resolve,
          readDir: (directory) => (directory === launchAgents ? [`com.nanoclaw.${FOREIGN}.plist`] : []),
          run: (command, args) => {
            if (command === 'launchctl' && args[0] === 'print' && args.length === 2) {
              return result(launchdDomain(args[1]!));
            }
            if (command === 'plutil') return result('{}');
            throw new Error(`Unexpected command: ${command}`);
          },
        },
      ),
    ).toThrow(/must contain exactly|does not match the exact crash-only service contract/);
  });

  it('fails closed on unknown same-prefix supervisor names', () => {
    expect(() =>
      discoverProjectSupervisorNames(
        { platform: 'macos', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
        {
          realpath: path.resolve,
          readDir: () => ['com.nanoclaw.not-a-uuid.plist'],
          run: () => result(''),
        },
      ),
    ).toThrow('cannot be classified');
  });

  it('fails closed when the supervisor directory cannot be enumerated', () => {
    expect(() =>
      discoverProjectSupervisorNames(
        { platform: 'macos', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
        {
          readDir: () => {
            const error = new Error('permission denied') as NodeJS.ErrnoException;
            error.code = 'EACCES';
            throw error;
          },
          run: () => result(''),
        },
      ),
    ).toThrow('Could not enumerate supervisor directory');
  });

  it('fails closed when the service manager cannot be enumerated', () => {
    expect(() =>
      discoverProjectSupervisorNames(
        { platform: 'macos', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
        {
          readDir: () => [],
          run: () => ({ status: 1, stdout: '', stderr: 'manager unavailable' }),
        },
      ),
    ).toThrow('Could not enumerate NanoClaw supervisors');
  });

  it('finds a manager-only old UUID LaunchAgent and ignores a proved foreign loaded job', () => {
    const homeDir = '/home/test';
    const oldLabel = `com.nanoclaw.${OLD}`;
    const foreignLabel = `com.nanoclaw.${FOREIGN}`;
    const found = discoverProjectSupervisorNames(
      { platform: 'macos', projectRoot: '/repo', homeDir, installId: CURRENT },
      {
        uid: 501,
        realpath: path.resolve,
        readDir: () => [],
        run: (command, args) => {
          if (command === 'launchctl' && args[0] === 'print' && args[1] === 'gui/501') {
            return result(launchdDomain('gui/501', [oldLabel, foreignLabel]));
          }
          if (command === 'launchctl' && args[0] === 'print' && args[1] === 'user/501') {
            return result(launchdDomain('user/501'));
          }
          if (command === 'launchctl' && args[0] === 'print' && args[1] === 'system') {
            return result(launchdDomain('system'));
          }
          if (command === 'launchctl' && args[0] === 'print') {
            return args[1]?.endsWith(oldLabel)
              ? result(launchdJob(OLD, '/repo', undefined, undefined, 7))
              : result(launchdJob(FOREIGN, '/other'));
          }
          throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
        },
      },
    );

    expect(found.additionalLaunchdLabels).toEqual([oldLabel]);
    expect(found.launchdLabels).not.toContain(foreignLabel);
    expect(found.currentRootLaunchdManagerStates[`gui/501/${oldLabel}`]).toMatchObject({
      mainPid: null,
      state: 'not running',
      lastExitCode: 7,
      quiescent: false,
    });
  });

  it('finds old and current definitions in both system launchd directories', () => {
    const homeDir = '/home/test';
    const userDir = path.join(homeDir, 'Library', 'LaunchAgents');
    const systemAgents = '/system/LaunchAgents';
    const systemDaemons = '/system/LaunchDaemons';
    const oldLabel = `com.nanoclaw.${OLD}`;
    const currentLabel = `com.nanoclaw.${CURRENT}`;
    const found = discoverProjectSupervisorNames(
      { platform: 'macos', projectRoot: '/repo', homeDir, installId: CURRENT },
      {
        uid: 501,
        systemLaunchAgentsDir: systemAgents,
        systemLaunchDaemonsDir: systemDaemons,
        realpath: path.resolve,
        readDir: (directory) =>
          directory === userDir ? [] : directory === systemAgents ? [`${oldLabel}.plist`] : [`${currentLabel}.plist`],
        run: (command, args) => {
          if (command === 'launchctl' && args[0] === 'print' && args.length === 2) {
            return result(launchdDomain(args[1]!));
          }
          if (command === 'plutil') {
            const filePath = args.at(-1)!;
            return filePath.includes(OLD)
              ? result(launchdPlist(oldLabel, OLD, '/repo'))
              : result(launchdPlist(currentLabel, CURRENT, '/repo'));
          }
          throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
        },
      },
    );

    expect(found.additionalLaunchdLabels).toEqual([oldLabel]);
    expect(found.currentRootLaunchdDefinitionPaths).toEqual([
      path.join(systemAgents, `${oldLabel}.plist`),
      path.join(systemDaemons, `${currentLabel}.plist`),
    ]);
  });

  it('fails closed on an unknown same-prefix definition in a system launchd directory', () => {
    expect(() =>
      discoverProjectSupervisorNames(
        { platform: 'macos', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
        {
          uid: 501,
          systemLaunchAgentsDir: '/system/LaunchAgents',
          systemLaunchDaemonsDir: '/system/LaunchDaemons',
          readDir: (directory) => (directory === '/system/LaunchDaemons' ? ['com.nanoclaw.not-a-uuid.plist'] : []),
          run: () => result(''),
        },
      ),
    ).toThrow('cannot be classified');
  });

  it('finds a manager-only old UUID job in the launchd system domain', () => {
    const oldLabel = `com.nanoclaw.${OLD}`;
    const found = discoverProjectSupervisorNames(
      { platform: 'macos', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
      {
        uid: 501,
        realpath: path.resolve,
        readDir: () => [],
        run: (command, args) => {
          if (command === 'launchctl' && args[0] === 'print' && args[1] === 'gui/501') {
            return result(launchdDomain('gui/501'));
          }
          if (command === 'launchctl' && args[0] === 'print' && args[1] === 'user/501') {
            return result(launchdDomain('user/501'));
          }
          if (command === 'launchctl' && args[0] === 'print' && args[1] === 'system') {
            return result(launchdDomain('system', [oldLabel]));
          }
          if (command === 'launchctl' && args[0] === 'print' && args[1] === `system/${oldLabel}`) {
            return result(launchdJob(OLD, '/repo', `/Library/LaunchAgents/${oldLabel}.plist`, 4242));
          }
          throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
        },
      },
    );

    expect(found.additionalLaunchdLabels).toEqual([oldLabel]);
    expect(found.currentRootLaunchdManagerTargets).toEqual([`system/${oldLabel}`]);
    expect(found.currentRootLaunchdManagerPids[`system/${oldLabel}`]).toBe(4242);
    expect(found.currentRootLaunchdManagerStates[`system/${oldLabel}`]).toMatchObject({
      mainPid: 4242,
      state: 'running',
      quiescent: false,
    });
  });

  it('ignores a proved foreign system definition without classifying it as mutable', () => {
    const foreignLabel = `com.nanoclaw.${FOREIGN}`;
    const foreignPath = `/system/LaunchDaemons/${foreignLabel}.plist`;
    const found = discoverProjectSupervisorNames(
      { platform: 'macos', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
      {
        uid: 501,
        systemLaunchAgentsDir: '/system/LaunchAgents',
        systemLaunchDaemonsDir: '/system/LaunchDaemons',
        realpath: path.resolve,
        readDir: (directory) => (directory === '/system/LaunchDaemons' ? [`${foreignLabel}.plist`] : []),
        run: (command, args) => {
          if (command === 'launchctl' && args[0] === 'print' && args.length === 2) {
            return result(launchdDomain(args[1]!));
          }
          if (command === 'plutil' && args.at(-1) === foreignPath) {
            return result(launchdPlist(foreignLabel, FOREIGN, '/other'));
          }
          throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
        },
      },
    );

    expect(found.launchdLabels).not.toContain(foreignLabel);
    expect(found.currentRootLaunchdDefinitionPaths).not.toContain(foreignPath);
  });

  it('enumerates user and system supervisors when an SSH-only account has no GUI domain', () => {
    const queried: string[] = [];
    const found = discoverProjectSupervisorNames(
      { platform: 'macos', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
      {
        uid: 501,
        readDir: () => [],
        run: (_command, args) => {
          queried.push(args[1]!);
          return args[1] === 'gui/501'
            ? {
                status: 125,
                stdout: '',
                stderr: 'Could not print domain: 125: Domain does not support specified action\n',
                error: new Error('launchctl exited 125'),
              }
            : result(launchdDomain(args[1]!));
        },
      },
    );
    expect(queried).toEqual(['gui/501', 'user/501', 'system']);
    expect(found.currentRootLaunchdManagerTargets).toEqual([]);
  });

  it.each(['gui/501', 'user/501', 'system'])('fails closed for an unrecognized failure in %s', (failedDomain) => {
    expect(() =>
      discoverProjectSupervisorNames(
        { platform: 'macos', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
        {
          uid: 501,
          readDir: () => [],
          run: (_command, args) =>
            args[1] === failedDomain
              ? { status: 125, stdout: '', stderr: 'permission denied' }
              : result(launchdDomain(args[1]!)),
        },
      ),
    ).toThrow('permission denied');
  });

  it.each(['user/501', 'system'])('does not treat a missing %s domain as an absent GUI domain', (failedDomain) => {
    expect(() =>
      discoverProjectSupervisorNames(
        { platform: 'macos', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
        {
          uid: 501,
          readDir: () => [],
          run: (_command, args) =>
            args[1] === failedDomain
              ? {
                  status: 125,
                  stdout: '',
                  stderr: 'Could not print domain: 125: Domain does not support specified action',
                }
              : result(launchdDomain(args[1]!)),
        },
      ),
    ).toThrow(`launchctl print ${failedDomain}`);
  });

  it('fails closed when the launchd system domain query fails', () => {
    expect(() =>
      discoverProjectSupervisorNames(
        { platform: 'macos', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
        {
          uid: 501,
          readDir: () => [],
          run: (_command, args) =>
            args[1] === 'gui/501'
              ? result(launchdDomain('gui/501'))
              : args[1] === 'user/501'
                ? result(launchdDomain('user/501'))
                : { status: 1, stdout: '', stderr: 'system manager denied' },
        },
      ),
    ).toThrow('system manager denied');
  });

  it('fails closed when launchd returns an incomplete system services table', () => {
    expect(() =>
      discoverProjectSupervisorNames(
        { platform: 'macos', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
        {
          uid: 501,
          readDir: () => [],
          run: (_command, args) =>
            args[1] === 'gui/501'
              ? result(launchdDomain('gui/501'))
              : args[1] === 'user/501'
                ? result(launchdDomain('user/501'))
                : result('system = {\nservice count = 1\nservices = {\n}\n}\n'),
        },
      ),
    ).toThrow('services table is incomplete');
  });

  it('discovers but rejects a Host job loaded in the unsupported user domain', () => {
    const label = `com.nanoclaw.${CURRENT}`;
    expect(() =>
      discoverProjectSupervisorNames(
        { platform: 'macos', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT, nodePath: '/node' },
        {
          uid: 501,
          realpath: path.resolve,
          readDir: () => [],
          run: (command, args) => {
            if (command !== 'launchctl' || args[0] !== 'print') {
              throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
            }
            if (args[1] === 'gui/501') return result(launchdDomain('gui/501'));
            if (args[1] === 'user/501') return result(launchdDomain('user/501', [label]));
            if (args[1] === 'system') return result(launchdDomain('system'));
            if (args[1] === `user/501/${label}`) return result(launchdJob(CURRENT, '/repo'));
            throw new Error(`Unexpected launchctl target: ${args[1]}`);
          },
        },
      ),
    ).toThrow('loaded in unsupported user/501');
  });

  it('fails closed when the same launchd label exists in gui and user domains', () => {
    const label = `com.nanoclaw.${OLD}`;
    expect(() =>
      discoverProjectSupervisorNames(
        { platform: 'macos', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
        {
          uid: 501,
          realpath: path.resolve,
          readDir: () => [],
          run: (_command, args) => {
            if (args[1] === 'gui/501') return result(launchdDomain('gui/501', [label]));
            if (args[1] === 'user/501') return result(launchdDomain('user/501', [label]));
            if (args[1] === 'system') return result(launchdDomain('system'));
            throw new Error(`Unexpected launchctl target: ${args[1]}`);
          },
        },
      ),
    ).toThrow('more than one definition or manager scope');
  });

  it('finds an old UUID systemd unit for this checkout in either manager scope', () => {
    const homeDir = '/home/test';
    const userDir = path.join(homeDir, '.config', 'systemd', 'user');
    const systemDir = '/system';
    const oldUnit = `nanoclaw-${OLD}.service`;
    const foreignUnit = `nanoclaw-${FOREIGN}.service`;
    const files = new Map([
      [path.join(userDir, oldUnit), systemdUnit(OLD, '/repo')],
      [path.join(systemDir, foreignUnit), systemdUnit(FOREIGN, '/other', 'system')],
    ]);
    const found = discoverProjectSupervisorNames(
      { platform: 'linux', projectRoot: '/repo', homeDir, installId: CURRENT },
      {
        readInitComm: () => 'systemd\n',
        systemUnitDir: systemDir,
        realpath: path.resolve,
        readDir: (directory) => (directory === userDir ? [oldUnit] : directory === systemDir ? [foreignUnit] : []),
        readFile: (filePath) => files.get(filePath)!,
        run: (command, args) => {
          if (command !== 'systemctl') throw new Error(`Unexpected command: ${command}`);
          if (args.includes('list-units') || args.includes('list-unit-files')) return result('');
          if (args.includes('show')) return result(absentSystemdManager());
          throw new Error(`Unexpected systemctl args: ${args.join(' ')}`);
        },
      },
    );

    expect(found.additionalSystemdUnitNames).toEqual([oldUnit]);
    expect(found.systemdUnitNames).not.toContain(foreignUnit);
  });

  it('retains a PID-zero manager restart transition while ignoring a proved foreign cached unit', () => {
    const homeDir = '/home/test';
    const oldUnit = `nanoclaw-${OLD}.service`;
    const foreignUnit = `nanoclaw-${FOREIGN}.service`;
    const found = discoverProjectSupervisorNames(
      { platform: 'linux', projectRoot: '/repo', homeDir, installId: CURRENT },
      {
        readInitComm: () => 'systemd\n',
        systemUnitDir: '/system',
        realpath: path.resolve,
        readDir: () => [],
        readFile: () => {
          throw new Error('No unit file should be read');
        },
        run: (command, args) => {
          if (command !== 'systemctl') throw new Error(`Unexpected command: ${command}`);
          if (args.includes('list-units')) {
            return args[0] === '--user'
              ? result(`${oldUnit} loaded inactive dead NanoClaw\n${foreignUnit} loaded inactive dead NanoClaw\n`)
              : result('');
          }
          if (args.includes('list-unit-files')) return result('');
          if (args.includes('show')) {
            return args.includes(oldUnit)
              ? result(loadedSystemdManager(OLD, '/repo', undefined, 0, 'activating', 'auto-restart-queued'))
              : result(loadedSystemdManager(FOREIGN, '/other'));
          }
          throw new Error(`Unexpected systemctl args: ${args.join(' ')}`);
        },
      },
    );

    expect(found.additionalSystemdUnitNames).toEqual([oldUnit]);
    expect(found.systemdUnitNames).not.toContain(foreignUnit);
    expect(found.currentRootSystemdManagerPids[`user/${oldUnit}`]).toBeNull();
    expect(found.currentRootSystemdManagerStates[`user/${oldUnit}`]).toMatchObject({
      mainPid: null,
      activeState: 'activating',
      subState: 'auto-restart-queued',
      quiescent: false,
    });
  });

  it('retains an inactive/dead manager with an official queued Job as non-quiescent discovery evidence', () => {
    const oldUnit = `nanoclaw-${OLD}.service`;
    const found = discoverProjectSupervisorNames(
      { platform: 'linux', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
      {
        readInitComm: () => 'systemd\n',
        systemUnitDir: '/system',
        realpath: path.resolve,
        readDir: () => [],
        run: (command, args) => {
          if (command !== 'systemctl') throw new Error(`Unexpected command: ${command}`);
          if (args.includes('list-units')) {
            return args[0] === '--user' ? result(`${oldUnit} loaded inactive dead NanoClaw\n`) : result('');
          }
          if (args.includes('list-unit-files')) return result('');
          if (args.includes('show')) {
            expect(args).toContain('--property=Job');
            return result(loadedSystemdManager(OLD, '/repo', undefined, 0, 'inactive', 'dead', 812));
          }
          throw new Error(`Unexpected systemctl args: ${args.join(' ')}`);
        },
      },
    );

    expect(found.currentRootSystemdManagerStates[`user/${oldUnit}`]).toMatchObject({
      mainPid: null,
      jobId: 812,
      activeState: 'inactive',
      subState: 'dead',
      quiescent: false,
    });
  });

  it('finds a failed manager-only systemd unit whose list row starts with a bullet', () => {
    const oldUnit = `nanoclaw-${OLD}.service`;
    const found = discoverProjectSupervisorNames(
      { platform: 'linux', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
      {
        readInitComm: () => 'systemd\n',
        systemUnitDir: '/system',
        realpath: path.resolve,
        readDir: () => [],
        run: (command, args) => {
          if (command !== 'systemctl') throw new Error(`Unexpected command: ${command}`);
          if (args.includes('list-units')) {
            return args[0] === '--user' ? result(`● ${oldUnit} loaded failed failed NanoClaw\n`) : result('');
          }
          if (args.includes('list-unit-files')) return result('');
          if (args.includes('show')) return result(loadedSystemdManager(OLD, '/repo'));
          throw new Error(`Unexpected systemctl args: ${args.join(' ')}`);
        },
      },
    );

    expect(found.additionalSystemdUnitNames).toEqual([oldUnit]);
  });

  describe('same-prefix helper units', () => {
    const helper = 'nanoclaw-backup-mirror-measure3.service';
    const helperExecStart =
      '{ path=/usr/bin/time ; argv[]=/usr/bin/time -v -o /data/nanoclaw/tmp/rss.txt /data/nanoclaw/tmp/node_modules/.bin/tsx -e import("./src/workflow/backup-mirror.ts") ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }';
    const hostExecStart =
      '{ path=/usr/local/bin/node ; argv[]=/usr/local/bin/node /data/other/dist/index.js ; ignore_errors=no }';
    const discoverWithManagerUnit = (execStart: string | null) =>
      discoverProjectSupervisorNames(
        { platform: 'linux', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
        {
          readInitComm: () => 'systemd\n',
          systemUnitDir: '/system',
          realpath: path.resolve,
          readDir: () => [],
          run: (command, args) => {
            if (command !== 'systemctl') throw new Error(`Unexpected command: ${command}`);
            if (args.includes('list-units')) {
              return args[0] === '--user' ? result('') : result(`${helper} loaded inactive dead measure\n`);
            }
            if (args.includes('list-unit-files')) return result('');
            if (args.includes('show') && args.includes(helper)) {
              expect(args).toContain('--property=ExecStart');
              return execStart === null ? { status: 1, stdout: '', stderr: 'Access denied' } : result(execStart);
            }
            throw new Error(`Unexpected systemctl args: ${args.join(' ')}`);
          },
        },
      );
    const discoverWithDefinitionFile = (contents: string | Error) =>
      discoverProjectSupervisorNames(
        { platform: 'linux', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
        {
          readInitComm: () => 'systemd\n',
          systemUnitDir: '/system',
          realpath: path.resolve,
          readDir: (directory) => (directory === '/system' ? [helper] : []),
          readFile: () => {
            if (contents instanceof Error) throw contents;
            return contents;
          },
          run: (command, args) => {
            if (command !== 'systemctl') throw new Error(`Unexpected command: ${command}`);
            if (args.includes('list-units') || args.includes('list-unit-files')) return result('');
            throw new Error(`Unexpected systemctl args: ${args.join(' ')}`);
          },
        },
      );

    it('ignores a manager-visible helper unit that does not run the Host', () => {
      const found = discoverWithManagerUnit(helperExecStart);
      expect(found.additionalSystemdUnitNames).toEqual([]);
    });

    it('fails closed on a manager-visible unit that runs the Host entrypoint', () => {
      expect(() => discoverWithManagerUnit(hostExecStart)).toThrow('cannot be classified');
    });

    it('fails closed when a manager-visible unit hides its ExecStart', () => {
      expect(() => discoverWithManagerUnit('')).toThrow('cannot be classified');
      expect(() => discoverWithManagerUnit(null)).toThrow('Could not enumerate');
    });

    it('ignores a helper definition file and fails closed on a Host or unreadable one', () => {
      expect(
        discoverWithDefinitionFile('[Service]\nExecStart=/usr/bin/tsx /repo/src/workflow/backup-mirror.ts\n')
          .additionalSystemdUnitNames,
      ).toEqual([]);
      expect(() => discoverWithDefinitionFile('[Service]\nExecStart=/usr/bin/node /other/dist/index.js\n')).toThrow(
        'cannot be classified',
      );
      expect(() => discoverWithDefinitionFile(new Error('EACCES'))).toThrow('cannot be classified');
    });
  });

  it('fails closed on an unloaded legacy definition file', () => {
    const homeDir = '/home/test';
    const userDir = path.join(homeDir, '.config', 'systemd', 'user');
    const legacyPath = path.join(userDir, 'nanoclaw.service');
    expect(() =>
      discoverProjectSupervisorNames(
        { platform: 'linux', projectRoot: '/repo', homeDir, installId: CURRENT },
        {
          readInitComm: () => 'systemd\n',
          systemUnitDir: '/system',
          realpath: path.resolve,
          readDir: (directory) => (directory === userDir ? ['nanoclaw.service'] : []),
          readFile: () => systemdUnit('', '/repo').replace('Environment=NANOCLAW_INSTALL_ID=\n', ''),
          run: (command, args) => {
            if (command !== 'systemctl') throw new Error(`Unexpected command: ${command}`);
            if (args.includes('list-units') || args.includes('list-unit-files')) return result('');
            throw new Error(`Unexpected systemctl args: ${args.join(' ')}`);
          },
        },
      ),
    ).toThrow('Legacy global nanoclaw.service');
    expect(legacyPath).toContain('nanoclaw.service');
  });

  it('fails closed when systemd omits requested fields for a listed unit', () => {
    const oldUnit = `nanoclaw-${OLD}.service`;
    expect(() =>
      discoverProjectSupervisorNames(
        { platform: 'linux', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
        {
          readInitComm: () => 'systemd\n',
          systemUnitDir: '/system',
          realpath: path.resolve,
          readDir: () => [],
          run: (command, args) => {
            if (command !== 'systemctl') throw new Error(`Unexpected command: ${command}`);
            if (args.includes('list-units')) {
              return args[0] === '--user' ? result(`${oldUnit} loaded inactive dead NanoClaw\n`) : result('');
            }
            if (args.includes('list-unit-files')) return result('');
            if (args.includes('show')) return result('LoadState=not-found\n');
            throw new Error(`Unexpected systemctl args: ${args.join(' ')}`);
          },
        },
      ),
    ).toThrow('omitted ActiveState');
  });

  it('does not invoke systemctl when PID 1 explicitly is not systemd and no checkout unit exists', () => {
    const found = discoverProjectSupervisorNames(
      { platform: 'linux', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
      {
        readInitComm: () => 'init\n',
        systemUnitDir: '/system',
        readDir: () => [],
        run: () => {
          throw new Error('systemctl must not be invoked');
        },
      },
    );

    expect(found.currentRootSystemdDefinitionPaths).toEqual([]);
    expect(found.currentRootSystemdManagerTargets).toEqual([]);
  });

  it('fails closed when PID 1 cannot be read', () => {
    expect(() =>
      discoverProjectSupervisorNames(
        { platform: 'linux', projectRoot: '/repo', homeDir: '/home/test', installId: CURRENT },
        {
          readInitComm: () => {
            throw new Error('proc denied');
          },
          systemUnitDir: '/system',
          readDir: () => [],
          run: () => {
            throw new Error('systemctl must not be invoked');
          },
        },
      ),
    ).toThrow('Could not establish Linux PID 1');
  });

  it('fails closed without systemctl when a no-systemd host retains this checkout unit', () => {
    const homeDir = '/home/test';
    const userDir = path.join(homeDir, '.config', 'systemd', 'user');
    const unitName = `nanoclaw-${CURRENT}.service`;
    expect(() =>
      discoverProjectSupervisorNames(
        { platform: 'linux', projectRoot: '/repo', homeDir, installId: CURRENT, nodePath: '/node' },
        {
          readInitComm: () => 'init\n',
          systemUnitDir: '/system',
          realpath: path.resolve,
          readDir: (directory) => (directory === userDir ? [unitName] : []),
          readFile: () => systemdUnit(CURRENT, '/repo'),
          run: () => {
            throw new Error('systemctl must not be invoked');
          },
        },
      ),
    ).toThrow('unit for this checkout remains on disk');
  });

  it('ignores a proved foreign unit without systemctl on a no-systemd host', () => {
    const homeDir = '/home/test';
    const userDir = path.join(homeDir, '.config', 'systemd', 'user');
    const unitName = `nanoclaw-${FOREIGN}.service`;
    const found = discoverProjectSupervisorNames(
      { platform: 'linux', projectRoot: '/repo', homeDir, installId: CURRENT },
      {
        readInitComm: () => 'init\n',
        systemUnitDir: '/system',
        realpath: path.resolve,
        readDir: (directory) => (directory === userDir ? [unitName] : []),
        readFile: () => systemdUnit(FOREIGN, '/foreign'),
        run: () => {
          throw new Error('systemctl must not be invoked');
        },
      },
    );

    expect(found.systemdUnitNames).not.toContain(unitName);
  });

  it('treats symlink aliases of the checkout root as the same installation', () => {
    const homeDir = '/home/test';
    const launchAgents = path.join(homeDir, 'Library', 'LaunchAgents');
    const oldLabel = `com.nanoclaw.${OLD}`;
    const found = discoverProjectSupervisorNames(
      { platform: 'macos', projectRoot: '/private/repo', homeDir, installId: CURRENT },
      {
        uid: 501,
        readDir: (directory) => (directory === launchAgents ? [`${oldLabel}.plist`] : []),
        realpath: (value) => (value === '/repo' || value === '/private/repo' ? '/private/repo' : path.resolve(value)),
        run: (command, args) => {
          if (command === 'launchctl' && args[0] === 'print' && args.length === 2) {
            return result(launchdDomain(args[1]!));
          }
          if (command === 'plutil') return result(launchdPlist(oldLabel, OLD, '/repo'));
          throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
        },
      },
    );

    expect(found.additionalLaunchdLabels).toEqual([oldLabel]);
  });
});
