import { execFileSync, execSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { DATA_DIR } from '../src/shared/config.js';
import { log } from '../src/shared/log.js';
import { findAutostartDisabledMarker } from '../src/shared/host-lifecycle/autostart-marker.js';
import {
  inspectLaunchdDefinition,
  inspectLaunchdManager,
  launchdLogPaths,
  inspectSystemdDefinition,
  inspectSystemdManager,
  parseSystemdManagerProperties,
  systemdManagerHasDefinition,
  SYSTEMD_MANAGER_PROPERTIES,
  SUPERVISOR_CONTRACT_VERSION,
  type LaunchdDefinitionContract,
  type SystemdDefinitionContract,
} from '../src/shared/host-lifecycle/supervisor-contract.js';
import { acquireHostMaintenanceLease, type HostMaintenanceLease } from '../src/shared/host-runtime/maintenance-lock.js';
import { runHostMaintenanceOperation } from '../src/shared/host-runtime/maintenance-command.js';
import { ensureInstallId, isCanonicalInstallId, readRequiredInstallId } from '../src/shared/installation/install-id.js';
import {
  discoverProjectSupervisorNames,
  launchdLabelForInstall,
  type SupervisorDiscoveryResult,
} from '../src/shared/host-lifecycle/supervisor-discovery.js';
import { inspectSupervisorLifecycle } from '../src/host-lifecycle/supervisor-preflight.js';
import { systemdUserBusEnvironment } from '../src/shared/host-lifecycle/systemd-user-bus.js';
import { commandExists, getPlatform, getNodePath, getServiceManager, isRoot } from './platform.js';
import { emitStatus } from './status.js';

export { SUPERVISOR_CONTRACT_VERSION } from '../src/shared/host-lifecycle/supervisor-contract.js';

export { launchdLabelForInstall } from '../src/shared/host-lifecycle/supervisor-discovery.js';

export function systemdUnitNameForInstall(installId: string): string {
  if (!isCanonicalInstallId(installId)) throw new Error('Invalid install id for systemd unit');
  return `nanoclaw-${installId}.service`;
}

export async function run(_args: string[]): Promise<void> {
  const projectRoot = process.cwd();
  const platform = getPlatform();
  const nodePath = getNodePath();
  const homeDir = os.homedir();

  log.info('Setting up service', { platform, nodePath, projectRoot });

  let preparation: ServiceBuildPreparation;
  try {
    log.info('Stopping existing NanoClaw before build');
    preparation = prepareServiceBuild(projectRoot);
    log.info(
      preparation.stopResult === 'stopped'
        ? 'Existing NanoClaw stopped'
        : 'Fresh install — no outgoing Host build to stop',
    );
    log.info('Build succeeded');
  } catch (err) {
    const stage = err instanceof ServicePreparationError ? err.stage : 'stop';
    log.error(stage === 'stop' ? 'Could not prove the existing NanoClaw instance stopped' : 'Build failed', { err });
    emitStatus('SETUP_SERVICE', {
      SERVICE_TYPE: 'unknown',
      NODE_PATH: nodePath,
      PROJECT_PATH: projectRoot,
      STATUS: 'failed',
      ERROR: stage === 'stop' ? 'lifecycle_stop_failed' : 'build_failed',
      LOG: 'logs/setup.log',
    });
    process.exit(1);
  }

  fs.mkdirSync(path.join(projectRoot, 'logs'), { recursive: true });

  const releaseMaintenance = () => preparation.release();
  try {
    if (platform === 'macos') {
      setupLaunchd(projectRoot, nodePath, homeDir, { releaseMaintenanceImpl: releaseMaintenance });
    } else if (platform === 'linux') {
      setupLinux(projectRoot, nodePath, homeDir, releaseMaintenance);
    } else {
      emitStatus('SETUP_SERVICE', {
        SERVICE_TYPE: 'unknown',
        NODE_PATH: nodePath,
        PROJECT_PATH: projectRoot,
        STATUS: 'failed',
        ERROR: 'unsupported_platform',
        LOG: 'logs/setup.log',
      });
      process.exit(1);
    }
  } finally {
    preparation.release();
  }
}

type LifecycleCommandRunner = (file: string, args: string[]) => void;

const runLifecycleCommand: LifecycleCommandRunner = (file, args) => {
  execFileSync(file, args, { stdio: 'inherit' });
};

export function stopHostBeforeServiceBuild(
  projectRoot: string,
  deps: {
    existsSync?: (filePath: string) => boolean;
    runCommand?: LifecycleCommandRunner;
  } = {},
): 'stopped' | 'fresh-install' {
  const existsSync = deps.existsSync ?? fs.existsSync;
  const runCommand = deps.runCommand ?? runLifecycleCommand;
  const controlPath = path.join(projectRoot, 'dist', 'host-runtime', 'control-cli.js');
  const hostEntryPath = path.join(projectRoot, 'dist', 'index.js');
  const lifecycleStatePaths = [
    path.join(DATA_DIR, 'install-id'),
    path.join(DATA_DIR, 'host-runtime.lock'),
    path.join(DATA_DIR, 'host-ready.json'),
    path.join(DATA_DIR, 'started-containers.json'),
  ];

  if (!existsSync(controlPath)) {
    if (!existsSync(hostEntryPath) && !lifecycleStatePaths.some((filePath) => existsSync(filePath)))
      return 'fresh-install';
    runCommand('bash', [path.join(projectRoot, 'stop.sh')]);
    return 'stopped';
  }

  runCommand('bash', [path.join(projectRoot, 'stop.sh')]);
  return 'stopped';
}

export function startHostThroughLifecycleScript(
  projectRoot: string,
  runCommand: LifecycleCommandRunner = runLifecycleCommand,
): void {
  runCommand('bash', [path.join(projectRoot, 'start.sh')]);
}

export class ServicePreparationError extends Error {
  constructor(
    readonly stage: 'stop' | 'build',
    cause: unknown,
  ) {
    super(stage === 'stop' ? 'failed to stop the outgoing Host' : 'failed to build NanoClaw', { cause });
  }
}

export interface ServiceBuildPreparation {
  stopResult: 'stopped' | 'fresh-install';
  lease: HostMaintenanceLease;
  release(): void;
}

export function prepareServiceBuild(
  projectRoot: string,
  deps: {
    existsSync?: (filePath: string) => boolean;
    runLifecycle?: LifecycleCommandRunner;
    runBuild?: () => void;
    acquireLease?: (projectRoot: string) => HostMaintenanceLease;
    ensureInstallIdImpl?: (filePath: string) => string;
  } = {},
): ServiceBuildPreparation {
  let stopResult: 'stopped' | 'fresh-install';
  try {
    stopResult = stopHostBeforeServiceBuild(projectRoot, {
      existsSync: deps.existsSync,
      runCommand: deps.runLifecycle,
    });
  } catch (err) {
    throw new ServicePreparationError('stop', err);
  }

  let lease: HostMaintenanceLease | undefined;
  try {
    (deps.ensureInstallIdImpl ?? ensureInstallId)(path.join(DATA_DIR, 'install-id'));
    const runBuild =
      deps.runBuild ??
      (() => {
        runHostMaintenanceOperation(projectRoot, { kind: 'build' });
      });
    runBuild();
    lease = (deps.acquireLease ?? acquireHostMaintenanceLease)(projectRoot);
    lease.assertOwned();
  } catch (err) {
    lease?.release();
    throw new ServicePreparationError('build', err);
  }
  const heldLease = lease;
  if (!heldLease) throw new ServicePreparationError('build', new Error('Host maintenance lease was not acquired'));
  let released = false;
  return {
    stopResult,
    lease: heldLease,
    release(): void {
      if (released) return;
      heldLease.assertOwned();
      if (!heldLease.release()) throw new Error('Host maintenance lease ownership changed before service start');
      released = true;
    },
  };
}

export function launchdLogDirFor(homeDir: string, label = 'com.pinejay'): string {
  return path.dirname(launchdLogPaths(homeDir, label).stdout);
}

export function launchdLogPathsFor(homeDir: string, label = 'com.pinejay'): { stdout: string; stderr: string } {
  return launchdLogPaths(homeDir, label);
}

function escapePlistXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function renderPlistValue(value: unknown, depth: number): string {
  const indent = '    '.repeat(depth);
  if (typeof value === 'string') return `${indent}<string>${escapePlistXml(value)}</string>`;
  if (typeof value === 'boolean') return `${indent}<${value ? 'true' : 'false'}/>`;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return `${indent}<integer>${value}</integer>`;
  if (Array.isArray(value)) {
    return [`${indent}<array>`, ...value.map((item) => renderPlistValue(item, depth + 1)), `${indent}</array>`].join(
      '\n',
    );
  }
  if (value && typeof value === 'object') {
    const lines = [`${indent}<dict>`];
    for (const [key, item] of Object.entries(value)) {
      lines.push(`${'    '.repeat(depth + 1)}<key>${escapePlistXml(key)}</key>`);
      lines.push(renderPlistValue(item, depth + 1));
    }
    lines.push(`${indent}</dict>`);
    return lines.join('\n');
  }
  throw new Error('LaunchAgent definition contains an unsupported plist value');
}

function launchdDefinitionRecord(input: {
  nodePath: string;
  projectRoot: string;
  homeDir: string;
  installId: string;
  label?: string;
}): Record<string, unknown> {
  const { nodePath, projectRoot, homeDir, installId } = input;
  const { stdout, stderr } = launchdLogPathsFor(homeDir, input.label ?? launchdLabelForInstall(installId));
  return {
    Label: input.label ?? launchdLabelForInstall(installId),
    ProgramArguments: [nodePath, path.join(projectRoot, 'dist', 'index.js')],
    WorkingDirectory: projectRoot,
    RunAtLoad: true,
    KeepAlive: { SuccessfulExit: false },
    ExitTimeOut: 240,
    ThrottleInterval: 60,
    EnvironmentVariables: {
      HOME: homeDir,
      PATH: `/usr/local/bin:/usr/bin:/bin:${homeDir}/.local/bin`,
      NANOCLAW_INSTALL_ID: installId,
      NANOCLAW_SUPERVISOR_CONTRACT: SUPERVISOR_CONTRACT_VERSION,
    },
    StandardOutPath: stdout,
    StandardErrorPath: stderr,
  };
}

export function generateLaunchdPlist(input: {
  nodePath: string;
  projectRoot: string;
  homeDir: string;
  installId: string;
  label?: string;
}): string {
  const { nodePath, projectRoot, homeDir, installId } = input;
  const label = input.label ?? launchdLabelForInstall(installId);
  if (label !== launchdLabelForInstall(installId) && label !== `com.nanoclaw.${installId}`) {
    throw new Error('LaunchAgent label does not belong to this installation');
  }
  const definition = launchdDefinitionRecord(input);
  const plistPath = path.join(homeDir, 'Library', 'LaunchAgents', `${label}.plist`);
  inspectLaunchdDefinition(JSON.stringify(definition), plistPath, {
    definitionPaths: [plistPath],
    installId,
    labelOrUnit: label,
    projectRoot,
    executable: nodePath,
    homeDir,
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${renderPlistValue(definition, 0)}
</plist>`;
}

function quoteSystemdLiteral(value: string): string {
  if (/[\0\n\r]/.test(value)) throw new Error('systemd service values cannot contain NUL or line breaks');
  // Percent expansion remains active inside quotes, so literal path percent
  // signs must be doubled as well as ordinary C-style string escaping.
  return `"${value.replaceAll('%', '%%').replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

export function generateSystemdUnit(input: {
  nodePath: string;
  projectRoot: string;
  homeDir: string;
  isSystem: boolean;
  installId: string;
}): string {
  const { nodePath, projectRoot, homeDir, isSystem, installId } = input;
  const unitName = systemdUnitNameForInstall(installId);
  const source = `[Unit]
Description=NanoClaw Personal Assistant
After=network.target

[Service]
Type=simple
ExecStart=${quoteSystemdLiteral(nodePath)} ${quoteSystemdLiteral(path.join(projectRoot, 'dist', 'index.js'))}
WorkingDirectory=${quoteSystemdLiteral(projectRoot)}
# The Host accepts an authenticated local control request and exits zero after
# its own graceful shutdown. Clean stops remain stopped; crashes still restart.
Restart=on-failure
RestartSec=5
KillMode=process
Environment=${quoteSystemdLiteral(`HOME=${homeDir}`)}
Environment=${quoteSystemdLiteral(`PATH=/usr/local/bin:/usr/bin:/bin:${homeDir}/.local/bin`)}
Environment=${quoteSystemdLiteral(`NANOCLAW_INSTALL_ID=${installId}`)}
Environment=${quoteSystemdLiteral(`NANOCLAW_SUPERVISOR_CONTRACT=${SUPERVISOR_CONTRACT_VERSION}`)}
StandardOutput=${quoteSystemdLiteral(`append:${path.join(projectRoot, 'logs', 'nanoclaw.log')}`)}
StandardError=${quoteSystemdLiteral(`append:${path.join(projectRoot, 'logs', 'nanoclaw.error.log')}`)}

[Install]
WantedBy=${isSystem ? 'multi-user.target' : 'default.target'}`;
  const unitPath = isSystem
    ? path.join('/etc/systemd/system', unitName)
    : path.join(homeDir, '.config', 'systemd', 'user', unitName);
  inspectSystemdDefinition(source, unitPath, {
    definitionPaths: [unitPath],
    installId,
    labelOrUnit: unitName,
    projectRoot,
    executable: nodePath,
    homeDir,
    systemdScope: isSystem ? 'system' : 'user',
  });
  return source;
}

type SystemdScope = 'user' | 'system';
type SystemdManagerQuery = (scope: SystemdScope, unitName: string) => string;

function querySystemdManager(scope: SystemdScope, unitName: string): string {
  try {
    return execFileSync(
      'systemctl',
      [
        ...(scope === 'user' ? ['--user'] : []),
        'show',
        unitName,
        ...SYSTEMD_MANAGER_PROPERTIES.map((property) => `--property=${property}`),
      ],
      { encoding: 'utf8', env: systemdUserBusEnvironment() },
    );
  } catch (error) {
    throw new Error(`Could not inspect ${scope} systemd manager for ${unitName}`, { cause: error });
  }
}

export function assertSystemdServiceOwnedBeforeRewrite(
  input: {
    projectRoot: string;
    nodePath: string;
    homeDir: string;
    installId: string;
    desiredScope: SystemdScope;
  },
  deps: {
    existsSync?: (filePath: string) => boolean;
    readFileSync?: (filePath: string) => string;
    queryManager?: SystemdManagerQuery;
    systemUnitDir?: string;
  } = {},
): void {
  const existsSync = deps.existsSync ?? fs.existsSync;
  const readFileSync = deps.readFileSync ?? ((filePath: string) => fs.readFileSync(filePath, 'utf8'));
  const queryManager = deps.queryManager ?? querySystemdManager;
  const systemUnitDir = deps.systemUnitDir ?? '/etc/systemd/system';
  const unitName = systemdUnitNameForInstall(input.installId);
  const paths: Record<SystemdScope, { scoped: string; legacy: string }> = {
    user: {
      scoped: path.join(input.homeDir, '.config', 'systemd', 'user', unitName),
      legacy: path.join(input.homeDir, '.config', 'systemd', 'user', 'nanoclaw.service'),
    },
    system: {
      scoped: path.join(systemUnitDir, unitName),
      legacy: path.join(systemUnitDir, 'nanoclaw.service'),
    },
  };
  const definitions = new Map<SystemdScope, SystemdDefinitionContract>();

  for (const scope of ['user', 'system'] as const) {
    if (existsSync(paths[scope].legacy)) {
      throw new Error(`Legacy global ${scope} systemd unit still exists at ${paths[scope].legacy}`);
    }
    if (existsSync(paths[scope].scoped)) {
      if (scope !== input.desiredScope) {
        throw new Error(`Opposite-scope ${scope} systemd unit still exists at ${paths[scope].scoped}`);
      }
      definitions.set(
        scope,
        inspectSystemdDefinition(readFileSync(paths[scope].scoped), paths[scope].scoped, {
          definitionPaths: [paths[scope].scoped],
          installId: input.installId,
          labelOrUnit: unitName,
          projectRoot: input.projectRoot,
          executable: input.nodePath,
          homeDir: input.homeDir,
          systemdScope: scope,
        }),
      );
    }
  }

  for (const scope of ['user', 'system'] as const) {
    const legacy = parseSystemdManagerProperties(
      queryManager(scope, 'nanoclaw.service'),
      `${scope} systemd manager for nanoclaw.service`,
    );
    if (systemdManagerHasDefinition(legacy)) {
      throw new Error(`Legacy global ${scope} nanoclaw.service is still cached in systemd`);
    }
    const scoped = inspectSystemdManager(
      queryManager(scope, unitName),
      {
        definitionPaths: [paths[scope].scoped],
        installId: input.installId,
        labelOrUnit: unitName,
        projectRoot: input.projectRoot,
        executable: input.nodePath,
        homeDir: input.homeDir,
        systemdScope: scope,
      },
      definitions.get(scope),
    );
    if (!scoped) continue;
    if (scope !== input.desiredScope) {
      throw new Error(`Opposite-scope ${scope} ${unitName} is still cached in systemd`);
    }
  }
}

export { findAutostartDisabledMarker } from '../src/shared/host-lifecycle/autostart-marker.js';

type LaunchdJobReader = (target: string) => string | null;
type LaunchdJobRemover = (target: string) => void;
type LaunchdPlistReader = (plistPath: string) => string;

function readLaunchdPlistSource(plistPath: string): string {
  try {
    return execFileSync('plutil', ['-convert', 'json', '-o', '-', plistPath], { encoding: 'utf8' });
  } catch (error) {
    throw new Error(`Could not parse existing LaunchAgent ${plistPath}`, { cause: error });
  }
}

function assertOnDiskLaunchdPlistOwned(input: {
  plistPath: string;
  projectRoot: string;
  nodePath: string;
  installId: string;
  readPlist: LaunchdPlistReader;
}): LaunchdDefinitionContract | undefined {
  if (!fs.existsSync(input.plistPath)) return undefined;
  return inspectLaunchdDefinition(input.readPlist(input.plistPath), input.plistPath, {
    definitionPaths: [input.plistPath],
    installId: input.installId,
    labelOrUnit: path.basename(input.plistPath, '.plist'),
    projectRoot: input.projectRoot,
    executable: input.nodePath,
    homeDir: path.dirname(path.dirname(path.dirname(input.plistPath))),
  });
}

function readLaunchdJob(target: string): string | null {
  try {
    return execFileSync('launchctl', ['print', target], { encoding: 'utf8' });
  } catch (error) {
    if ((error as { status?: number }).status === 113) return null;
    throw new Error(`Could not establish whether launchd has ${target} loaded`, { cause: error });
  }
}

function removeLaunchdJob(target: string): void {
  try {
    execFileSync('launchctl', ['bootout', target], { stdio: 'ignore' });
  } catch (error) {
    if ((error as { status?: number }).status === 113) return;
    throw new Error(`Could not unload validated launchd job ${target}`, { cause: error });
  }
}

function inspectOwnedLaunchdJobBeforeMutation(
  projectRoot: string,
  nodePath: string,
  homeDir: string,
  installId: string,
  readJob: LaunchdJobReader,
  definition?: LaunchdDefinitionContract,
  label = launchdLabelForInstall(installId),
): { target: string; loaded: boolean } {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('Cannot address a user LaunchAgent without a numeric uid');
  const legacyTarget = `gui/${uid}/com.nanoclaw`;
  if (readJob(legacyTarget) !== null) {
    throw new Error('Legacy global com.nanoclaw job is still loaded; refusing a non-atomic cross-install replacement');
  }

  const target = `gui/${uid}/${label}`;
  const plistPath = path.join(homeDir, 'Library', 'LaunchAgents', `${label}.plist`);
  const loaded = readJob(target);
  if (loaded === null) return { target, loaded: false };
  inspectLaunchdManager(
    loaded,
    {
      definitionPaths: [plistPath],
      installId,
      labelOrUnit: label,
      projectRoot,
      executable: nodePath,
      homeDir,
    },
    definition,
  );
  return { target, loaded: true };
}

export function unloadOwnedLaunchdJobBeforeRewrite(
  projectRoot: string,
  nodePath: string,
  homeDir: string,
  installId: string,
  deps: {
    readJob?: LaunchdJobReader;
    removeJob?: LaunchdJobRemover;
    readPlist?: LaunchdPlistReader;
    label?: string;
  } = {},
): void {
  const label = deps.label ?? launchdLabelForInstall(installId);
  if (label !== launchdLabelForInstall(installId) && label !== `com.nanoclaw.${installId}`) {
    throw new Error('LaunchAgent label does not belong to this installation');
  }
  const plistPath = path.join(homeDir, 'Library', 'LaunchAgents', `${label}.plist`);
  const definition = assertOnDiskLaunchdPlistOwned({
    plistPath,
    projectRoot,
    nodePath,
    installId,
    readPlist: deps.readPlist ?? readLaunchdPlistSource,
  });
  const inspected = inspectOwnedLaunchdJobBeforeMutation(
    projectRoot,
    nodePath,
    homeDir,
    installId,
    deps.readJob ?? readLaunchdJob,
    definition,
    label,
  );
  if (inspected.loaded) (deps.removeJob ?? removeLaunchdJob)(inspected.target);
}

type RollbackSupervisorKind = 'launchd' | 'systemd-user' | 'systemd-system' | 'none';

export interface RollbackSupervisorNeutralization {
  kind: RollbackSupervisorKind;
  parkedDefinition: string | null;
}

function assertNoAdditionalProjectSupervisors(
  input: {
    platform: 'macos' | 'linux' | 'other';
    projectRoot: string;
    homeDir: string;
    installId: string;
    nodePath: string;
  },
  discover: typeof discoverProjectSupervisorNames = discoverProjectSupervisorNames,
): SupervisorDiscoveryResult {
  const found = discover(input);
  const additional = [...found.additionalLaunchdLabels, ...found.additionalSystemdUnitNames];
  if (additional.length > 0) {
    throw new Error(
      `Older installation-specific supervisors still point to this checkout: ${additional.join(', ')}; refusing an ambiguous lifecycle mutation`,
    );
  }
  if (input.platform === 'macos') {
    const uid = process.getuid?.();
    if (uid === undefined) throw new Error('Cannot verify launchd scopes without a numeric uid');
    const label = launchdLabelForInstall(input.installId, found);
    const expectedDefinition = path.join(input.homeDir, 'Library', 'LaunchAgents', `${label}.plist`);
    const unexpectedDefinitions = found.currentRootLaunchdDefinitionPaths.filter(
      (definitionPath) => definitionPath !== expectedDefinition,
    );
    const expectedTarget = `gui/${uid}/${label}`;
    const unexpectedTargets = found.currentRootLaunchdManagerTargets.filter((target) => target !== expectedTarget);
    if (unexpectedDefinitions.length > 0 || unexpectedTargets.length > 0) {
      throw new Error(
        `NanoClaw launchd supervision for this checkout exists outside the supported user LaunchAgent scope: ${[
          ...unexpectedDefinitions,
          ...unexpectedTargets,
        ].join(', ')}; refusing to touch it`,
      );
    }
  }
  return found;
}

type SystemdCommandRunner = (scope: SystemdScope, args: string[]) => string;

function runSystemdCommand(scope: SystemdScope, args: string[]): string {
  return execFileSync('systemctl', [...(scope === 'user' ? ['--user'] : []), ...args], {
    encoding: 'utf8',
    env: systemdUserBusEnvironment(),
  });
}

function assertInactiveSystemdUnit(scope: SystemdScope, unitName: string, run: SystemdCommandRunner): void {
  const source = run(scope, ['show', unitName, '--property=ActiveState', '--property=SubState']);
  const values = new Map<string, string>();
  for (const line of source.split('\n')) {
    const separator = line.indexOf('=');
    if (separator > 0) values.set(line.slice(0, separator), line.slice(separator + 1));
  }
  if (values.get('ActiveState') !== 'inactive' || values.get('SubState') !== 'dead') {
    throw new Error(`${scope} ${unitName} is not inactive/dead; refusing to let systemd signal it during rollback`);
  }
}

export function neutralizeStage4eSupervisorForRollback(
  input: {
    platform: 'macos' | 'linux' | 'other';
    projectRoot: string;
    nodePath: string;
    homeDir: string;
    installId: string;
  },
  deps: {
    now?: () => number;
    systemUnitDir?: string;
    launchdReadPlist?: LaunchdPlistReader;
    launchdReadJob?: LaunchdJobReader;
    launchdRemoveJob?: LaunchdJobRemover;
    systemdQueryManager?: SystemdManagerQuery;
    systemdRun?: SystemdCommandRunner;
    discoverSupervisors?: typeof discoverProjectSupervisorNames;
  } = {},
): RollbackSupervisorNeutralization {
  if (!isCanonicalInstallId(input.installId)) throw new Error('Invalid install id for supervisor rollback');
  const supervisors = assertNoAdditionalProjectSupervisors(input, deps.discoverSupervisors);
  const suffix = `stage4e-rollback-disabled-${(deps.now ?? Date.now)()}-${process.pid}`;

  if (input.platform === 'macos') {
    const label = launchdLabelForInstall(input.installId, supervisors);
    const launchAgentsDir = path.join(input.homeDir, 'Library', 'LaunchAgents');
    const legacyPlist = path.join(launchAgentsDir, 'com.nanoclaw.plist');
    const plistPath = path.join(launchAgentsDir, `${label}.plist`);
    if (fs.existsSync(legacyPlist)) {
      throw new Error(`Legacy global LaunchAgent still exists at ${legacyPlist}`);
    }
    const definition = assertOnDiskLaunchdPlistOwned({
      plistPath,
      projectRoot: input.projectRoot,
      nodePath: input.nodePath,
      installId: input.installId,
      readPlist: deps.launchdReadPlist ?? readLaunchdPlistSource,
    });
    const readJob = deps.launchdReadJob ?? readLaunchdJob;
    const inspected = inspectOwnedLaunchdJobBeforeMutation(
      input.projectRoot,
      input.nodePath,
      input.homeDir,
      input.installId,
      readJob,
      definition,
      label,
    );
    const parkedDefinition = fs.existsSync(plistPath) ? `${plistPath}.${suffix}` : null;
    if (parkedDefinition) fs.renameSync(plistPath, parkedDefinition);
    if (inspected.loaded) (deps.launchdRemoveJob ?? removeLaunchdJob)(inspected.target);
    const uid = process.getuid?.();
    if (uid === undefined) throw new Error('Cannot verify LaunchAgent removal without a numeric uid');
    if (readJob(`gui/${uid}/${label}`) !== null) {
      throw new Error(`LaunchAgent ${label} remained loaded after validated bootout`);
    }
    return { kind: 'launchd', parkedDefinition };
  }

  if (input.platform !== 'linux') return { kind: 'none', parkedDefinition: null };

  const unitName = systemdUnitNameForInstall(input.installId);
  const systemUnitDir = deps.systemUnitDir ?? '/etc/systemd/system';
  const paths: Record<SystemdScope, { scoped: string; legacy: string }> = {
    user: {
      scoped: path.join(input.homeDir, '.config', 'systemd', 'user', unitName),
      legacy: path.join(input.homeDir, '.config', 'systemd', 'user', 'nanoclaw.service'),
    },
    system: {
      scoped: path.join(systemUnitDir, unitName),
      legacy: path.join(systemUnitDir, 'nanoclaw.service'),
    },
  };
  const queryManager = deps.systemdQueryManager ?? querySystemdManager;
  const cached = new Map<string, string>();
  const queryCached: SystemdManagerQuery = (scope, requestedUnit) => {
    const key = `${scope}:${requestedUnit}`;
    const existing = cached.get(key);
    if (existing !== undefined) return existing;
    const value = queryManager(scope, requestedUnit);
    cached.set(key, value);
    return value;
  };
  const candidates: SystemdScope[] = [];
  for (const scope of ['user', 'system'] as const) {
    if (fs.existsSync(paths[scope].legacy)) {
      throw new Error(`Legacy global ${scope} systemd unit still exists at ${paths[scope].legacy}`);
    }
    const legacy = parseSystemdManagerProperties(
      queryCached(scope, 'nanoclaw.service'),
      `${scope} systemd manager for nanoclaw.service`,
    );
    if (systemdManagerHasDefinition(legacy)) {
      throw new Error(`Legacy global ${scope} nanoclaw.service is still cached in systemd`);
    }
    const scoped = parseSystemdManagerProperties(
      queryCached(scope, unitName),
      `${scope} systemd manager for ${unitName}`,
    );
    if (fs.existsSync(paths[scope].scoped) || systemdManagerHasDefinition(scoped)) candidates.push(scope);
  }
  if (candidates.length > 1) throw new Error(`Both user and system ${unitName} exist; refusing ambiguous rollback`);
  if (candidates.length === 0) return { kind: 'none', parkedDefinition: null };

  const scope = candidates[0]!;
  assertSystemdServiceOwnedBeforeRewrite(
    {
      projectRoot: input.projectRoot,
      nodePath: input.nodePath,
      homeDir: input.homeDir,
      installId: input.installId,
      desiredScope: scope,
    },
    { systemUnitDir, queryManager: queryCached },
  );
  const run = deps.systemdRun ?? runSystemdCommand;
  assertInactiveSystemdUnit(scope, unitName, run);
  run(scope, ['disable', unitName]);
  const unitPath = paths[scope].scoped;
  const parkedDefinition = fs.existsSync(unitPath) ? `${unitPath}.${suffix}` : null;
  if (parkedDefinition) fs.renameSync(unitPath, parkedDefinition);
  run(scope, ['daemon-reload']);

  for (const checkedScope of ['user', 'system'] as const) {
    const legacyAfter = parseSystemdManagerProperties(
      queryManager(checkedScope, 'nanoclaw.service'),
      `${checkedScope} systemd manager for nanoclaw.service`,
    );
    const scopedAfter = parseSystemdManagerProperties(
      queryManager(checkedScope, unitName),
      `${checkedScope} systemd manager for ${unitName}`,
    );
    if (systemdManagerHasDefinition(legacyAfter) || systemdManagerHasDefinition(scopedAfter)) {
      throw new Error(`${checkedScope} systemd manager retained NanoClaw supervision after disable and daemon-reload`);
    }
  }
  return { kind: scope === 'user' ? 'systemd-user' : 'systemd-system', parkedDefinition };
}

export function setupLaunchd(
  projectRoot: string,
  nodePath: string,
  homeDir: string,
  deps: {
    installIdImpl?: string;
    startHostImpl?: (projectRoot: string) => void;
    releaseMaintenanceImpl?: () => void;
    launchdReadPlistImpl?: LaunchdPlistReader;
    launchdReadJobImpl?: LaunchdJobReader;
    launchdRemoveJobImpl?: LaunchdJobRemover;
    launchdListImpl?: () => string;
    emitStatusImpl?: typeof emitStatus;
    discoverSupervisorsImpl?: typeof discoverProjectSupervisorNames;
    findAutostartMarkerImpl?: typeof findAutostartDisabledMarker;
  } = {},
): void {
  const installId = deps.installIdImpl ?? readRequiredInstallId(path.join(DATA_DIR, 'install-id'));
  if (!isCanonicalInstallId(installId)) throw new Error('Invalid setup installation id');
  const legacyPlistPath = path.join(homeDir, 'Library', 'LaunchAgents', 'com.nanoclaw.plist');
  const startHost = deps.startHostImpl ?? startHostThroughLifecycleScript;
  const releaseMaintenance = deps.releaseMaintenanceImpl ?? (() => undefined);
  const emitServiceStatus = deps.emitStatusImpl ?? emitStatus;

  const disabledMarker = (deps.findAutostartMarkerImpl ?? findAutostartDisabledMarker)(homeDir);
  const forceAutostart = process.env.NANOCLAW_FORCE_AUTOSTART === '1';

  const supervisors = assertNoAdditionalProjectSupervisors(
    { platform: 'macos', projectRoot, homeDir, installId, nodePath },
    deps.discoverSupervisorsImpl,
  );
  const label = launchdLabelForInstall(installId, supervisors);
  const plistPath = path.join(homeDir, 'Library', 'LaunchAgents', `${label}.plist`);

  if (fs.existsSync(legacyPlistPath)) {
    throw new Error(
      `Legacy global LaunchAgent exists at ${legacyPlistPath}; move it aside after proving its Host is stopped`,
    );
  }
  unloadOwnedLaunchdJobBeforeRewrite(projectRoot, nodePath, homeDir, installId, {
    readPlist: deps.launchdReadPlistImpl,
    readJob: deps.launchdReadJobImpl,
    removeJob: deps.launchdRemoveJobImpl,
    label,
  });

  if (!forceAutostart) {
    log.warn('launchd autostart is disabled by default — skipping LaunchAgent install/load', {
      ...(disabledMarker ? { marker: disabledMarker } : {}),
    });
    if (fs.existsSync(plistPath)) {
      const disabledDir = disabledMarker
        ? path.dirname(disabledMarker)
        : path.join(path.dirname(plistPath), '_disabled-autostart-default');
      fs.mkdirSync(disabledDir, { recursive: true });
      const parkedPath = path.join(
        disabledDir,
        `${path.basename(plistPath)}.setup-disabled-${Date.now()}-${process.pid}`,
      );
      fs.renameSync(plistPath, parkedPath);
      log.info('Parked the owned LaunchAgent before detached startup', { parkedPath });
    }

    releaseMaintenance();
    startHost(projectRoot);
    log.info('To start NanoClaw manually:');
    log.info(`  cd ${projectRoot} && bash start.sh`);
    log.info('To explicitly enable launchd autostart: NANOCLAW_FORCE_AUTOSTART=1 pnpm run setup');
    emitServiceStatus('SETUP_SERVICE', {
      SERVICE_TYPE: 'launchd',
      NODE_PATH: nodePath,
      PROJECT_PATH: projectRoot,
      AUTOSTART_DISABLED: true,
      ...(disabledMarker ? { DISABLED_MARKER: disabledMarker } : {}),
      SERVICE_LOADED: false,
      STATUS: 'success',
      LOG: 'logs/setup.log',
    });
    return;
  }

  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  fs.mkdirSync(launchdLogDirFor(homeDir, label), { recursive: true });

  const plist = generateLaunchdPlist({ nodePath, projectRoot, homeDir, installId, label });

  fs.writeFileSync(plistPath, plist);
  log.info('Wrote launchd plist', { plistPath });

  releaseMaintenance();
  startHost(projectRoot);
  log.info('NanoClaw started through start.sh');

  let serviceLoaded = false;
  try {
    const output = deps.launchdListImpl?.() ?? execSync('launchctl list', { encoding: 'utf-8' });
    serviceLoaded = output.includes(label);
  } catch {}

  emitServiceStatus('SETUP_SERVICE', {
    SERVICE_TYPE: 'launchd',
    NODE_PATH: nodePath,
    PROJECT_PATH: projectRoot,
    PLIST_PATH: plistPath,
    STDOUT_LOG: launchdLogPathsFor(homeDir, label).stdout,
    STDERR_LOG: launchdLogPathsFor(homeDir, label).stderr,
    SERVICE_LOADED: serviceLoaded,
    STATUS: 'success',
    LOG: 'logs/setup.log',
  });
}

function setupLinux(projectRoot: string, nodePath: string, homeDir: string, releaseMaintenance: () => void): void {
  const lifecycle = inspectSupervisorLifecycle(projectRoot, nodePath, { platform: 'linux', homeDir });
  const serviceManager = getServiceManager();

  if (serviceManager === 'systemd') {
    setupSystemd(projectRoot, nodePath, homeDir, releaseMaintenance);
  } else {
    if (lifecycle.startDecision !== 'none') {
      throw new Error('A NanoClaw systemd unit still owns this checkout, so setup cannot select bare mode');
    }
    setupNohupService(projectRoot, nodePath, releaseMaintenance);
  }
}

function checkDockerGroupStale(): boolean {
  try {
    execSync('systemd-run --user --pipe --wait docker info', {
      stdio: 'pipe',
      timeout: 10000,
      env: systemdUserBusEnvironment(),
    });
    return false;
  } catch {
    try {
      execSync('docker info', { stdio: 'pipe', timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  }
}

export function setupSystemd(
  projectRoot: string,
  nodePath: string,
  homeDir: string,
  releaseMaintenance: () => void,
  deps: {
    runningAsRoot?: boolean;
    ownershipDeps?: Parameters<typeof assertSystemdServiceOwnedBeforeRewrite>[1];
    discoverSupervisorsImpl?: typeof discoverProjectSupervisorNames;
    installIdImpl?: string;
  } = {},
): void {
  const runningAsRoot = deps.runningAsRoot ?? isRoot();
  const installId = deps.installIdImpl ?? readRequiredInstallId(path.join(DATA_DIR, 'install-id'));
  const unitName = systemdUnitNameForInstall(installId);

  assertNoAdditionalProjectSupervisors(
    { platform: 'linux', projectRoot, homeDir, installId, nodePath },
    deps.discoverSupervisorsImpl,
  );

  let unitPath: string;
  const scope: SystemdScope = runningAsRoot ? 'system' : 'user';

  if (runningAsRoot) {
    unitPath = path.join('/etc/systemd/system', unitName);
    log.info('Running as root — installing system-level systemd unit');
  } else {
    const unitDir = path.join(homeDir, '.config', 'systemd', 'user');
    unitPath = path.join(unitDir, unitName);
  }

  const unit = generateSystemdUnit({ nodePath, projectRoot, homeDir, isSystem: runningAsRoot, installId });

  assertSystemdServiceOwnedBeforeRewrite(
    {
      projectRoot,
      nodePath,
      homeDir,
      installId,
      desiredScope: scope,
    },
    deps.ownershipDeps,
  );

  inspectSystemdDefinition(unit, unitPath, {
    definitionPaths: [unitPath],
    installId,
    labelOrUnit: unitName,
    projectRoot,
    executable: nodePath,
    homeDir,
    systemdScope: scope,
  });

  fs.mkdirSync(path.dirname(unitPath), { recursive: true });
  fs.writeFileSync(unitPath, unit);
  log.info('Wrote systemd unit', { unitPath });

  // Detect stale docker group before starting (user systemd only). The user
  // systemd manager is a long-running process whose group list is frozen at
  // login, so `usermod -aG docker` mid-session doesn't reach it. Rather than
  // require the user to log out + back in, punch a POSIX ACL onto the socket
  // that grants the current user rw directly. This is temporary — the socket
  // is recreated by dockerd on restart (and by then the user has relogged, so
  // normal group perms apply again).
  let dockerGroupStale = !runningAsRoot && checkDockerGroupStale();
  if (dockerGroupStale) {
    log.warn('Docker group not active in systemd session — user was likely added to docker group mid-session');
    if (commandExists('setfacl')) {
      const user = execSync('whoami', { encoding: 'utf-8' }).trim();
      try {
        execSync(`sudo setfacl -m u:${user}:rw /var/run/docker.sock`, {
          stdio: 'inherit',
        });
        log.info('Applied temporary ACL to /var/run/docker.sock (resets on docker restart or reboot)');
        dockerGroupStale = false;
      } catch (err) {
        log.warn('Failed to apply setfacl workaround', { err });
      }
    } else {
      log.warn('setfacl not installed — cannot apply automatic workaround');
    }
  }

  if (!runningAsRoot) {
    try {
      execSync('loginctl enable-linger', { stdio: 'ignore' });
      log.info('Enabled loginctl linger for current user');
    } catch (err) {
      log.warn('loginctl enable-linger failed — service may stop on SSH logout', { err });
    }
  }

  runSystemdCommand(scope, ['daemon-reload']);
  runSystemdCommand(scope, ['enable', unitName]);

  releaseMaintenance();
  startHostThroughLifecycleScript(projectRoot);

  let serviceLoaded = false;
  try {
    runSystemdCommand(scope, ['is-active', unitName]);
    serviceLoaded = true;
  } catch {}

  emitStatus('SETUP_SERVICE', {
    SERVICE_TYPE: runningAsRoot ? 'systemd-system' : 'systemd-user',
    NODE_PATH: nodePath,
    PROJECT_PATH: projectRoot,
    UNIT_PATH: unitPath,
    SERVICE_LOADED: serviceLoaded,
    ...(dockerGroupStale ? { DOCKER_GROUP_STALE: true } : {}),
    LINGER_ENABLED: !runningAsRoot,
    STATUS: 'success',
    LOG: 'logs/setup.log',
  });
}

export function generateNohupWrapper(input: { projectRoot: string; nodePath: string }): string {
  const { projectRoot } = input;

  const lines = [
    '#!/bin/bash',
    '# start-nanoclaw.sh — Delegate to the repository lifecycle scripts',
    '',
    'set -euo pipefail',
    '',
    `cd ${JSON.stringify(projectRoot)}`,
    '',
    `bash ${JSON.stringify(path.join(projectRoot, 'stop.sh'))}`,
    `exec bash ${JSON.stringify(path.join(projectRoot, 'start.sh'))}`,
  ];
  return lines.join('\n') + '\n';
}

function setupNohupFallback(projectRoot: string, nodePath: string): string {
  log.warn('No systemd detected — generating nohup wrapper script');

  const wrapperPath = path.join(projectRoot, 'start-nanoclaw.sh');
  const wrapper = generateNohupWrapper({ projectRoot, nodePath });

  fs.writeFileSync(wrapperPath, wrapper, { mode: 0o755 });
  log.info('Wrote nohup wrapper script', { wrapperPath });

  return wrapperPath;
}

export function setupNohupService(
  projectRoot: string,
  nodePath: string,
  releaseMaintenance: () => void,
  deps: {
    writeWrapperImpl?: (projectRoot: string, nodePath: string) => string;
    startHostImpl?: (projectRoot: string) => void;
    emitStatusImpl?: typeof emitStatus;
  } = {},
): void {
  const wrapperPath = (deps.writeWrapperImpl ?? setupNohupFallback)(projectRoot, nodePath);
  releaseMaintenance();
  (deps.startHostImpl ?? startHostThroughLifecycleScript)(projectRoot);
  (deps.emitStatusImpl ?? emitStatus)('SETUP_SERVICE', {
    SERVICE_TYPE: 'nohup',
    NODE_PATH: nodePath,
    PROJECT_PATH: projectRoot,
    WRAPPER_PATH: wrapperPath,
    SERVICE_LOADED: false,
    FALLBACK: 'wsl_no_systemd',
    STATUS: 'success',
    LOG: 'logs/setup.log',
  });
}
