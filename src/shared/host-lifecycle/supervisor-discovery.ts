import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isCanonicalInstallId } from '../installation/install-id.js';

import {
  inspectLaunchdDefinition,
  inspectLaunchdManager,
  inspectSystemdDefinition,
  inspectSystemdManager,
  SYSTEMD_MANAGER_PROPERTIES,
  type ContractExpectation,
  type LaunchdDefinitionContract,
  type SystemdDefinitionContract,
} from './supervisor-contract.js';
import { systemdUserBusEnvironment } from './systemd-user-bus.js';

const INSTALL_ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const LAUNCHD_LABEL = new RegExp(`^com\\.(?:nanoclaw|pinejay)(?:\\.(${INSTALL_ID}))?$`);
const LAUNCHD_FILE = new RegExp(`^com\\.(?:nanoclaw|pinejay)(?:\\.(${INSTALL_ID}))?\\.plist$`);
const SYSTEMD_UNIT = new RegExp(`^nanoclaw(?:-(${INSTALL_ID}))?\\.service$`);

export interface LaunchdSupervisorManagerState {
  mainPid: number | null;
  state: 'running' | 'not running';
  lastExitCode: number | null;
  quiescent: boolean;
}

export interface SystemdSupervisorManagerState {
  mainPid: number | null;
  jobId: number | null;
  activeState: string;
  subState: string;
  quiescent: boolean;
}

export interface SupervisorDiscoveryResult {
  launchdLabels: string[];
  systemdUnitNames: string[];
  additionalLaunchdLabels: string[];
  additionalSystemdUnitNames: string[];
  currentRootLaunchdDefinitionPaths: string[];
  currentRootLaunchdManagerTargets: string[];
  currentRootLaunchdManagerPids: Record<string, number | null>;
  currentRootLaunchdManagerStates: Record<string, LaunchdSupervisorManagerState>;
  currentRootSystemdDefinitionPaths: string[];
  currentRootSystemdManagerTargets: string[];
  currentRootSystemdManagerPids: Record<string, number | null>;
  currentRootSystemdManagerStates: Record<string, SystemdSupervisorManagerState>;
}

export function launchdLabelForInstall(
  installId: string,
  result?: Pick<SupervisorDiscoveryResult, 'currentRootLaunchdDefinitionPaths' | 'currentRootLaunchdManagerTargets'>,
): string {
  if (!isCanonicalInstallId(installId)) throw new Error('Invalid install id for launchd label');
  const labels = [`com.pinejay.${installId}`, `com.nanoclaw.${installId}`];
  const existing = labels.filter(
    (label) =>
      result?.currentRootLaunchdDefinitionPaths.some((file) => path.basename(file) === `${label}.plist`) ||
      result?.currentRootLaunchdManagerTargets.some((target) => target.endsWith(`/${label}`)),
  );
  if (existing.length > 1)
    throw new Error(`Both Pinejay and legacy launchd supervisors exist for installation ${installId}`);
  return existing[0] ?? labels[0]!;
}

export interface SupervisorDiscoveryCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export interface SupervisorDiscoveryDependencies {
  run?: (command: string, args: string[]) => SupervisorDiscoveryCommandResult;
  readDir?: (directory: string) => string[];
  readFile?: (filePath: string) => string;
  realpath?: (filePath: string) => string;
  uid?: number;
  systemLaunchAgentsDir?: string;
  systemLaunchDaemonsDir?: string;
  systemUnitDir?: string;
  readInitComm?: () => string;
}

export type LinuxInitSystem = 'systemd' | 'other';

export function detectLinuxInitSystem(
  readInitComm: () => string = () => fs.readFileSync('/proc/1/comm', 'utf8'),
): LinuxInitSystem {
  let init: string;
  try {
    init = readInitComm().trim();
  } catch (error) {
    throw new Error('Could not establish Linux PID 1 from /proc/1/comm', { cause: error });
  }
  if (!init || /[\0\r\n]/.test(init)) throw new Error('/proc/1/comm did not contain one process name');
  return init === 'systemd' ? 'systemd' : 'other';
}

function defaultRun(command: string, args: string[]): SupervisorDiscoveryCommandResult {
  try {
    return {
      status: 0,
      stdout: execFileSync(command, args, { encoding: 'utf8', env: systemdUserBusEnvironment() }),
      stderr: '',
    };
  } catch (error) {
    const failure = error as { status?: number | null; stdout?: string | Buffer; stderr?: string | Buffer };
    return {
      status: failure.status ?? null,
      stdout: typeof failure.stdout === 'string' ? failure.stdout : (failure.stdout?.toString() ?? ''),
      stderr: typeof failure.stderr === 'string' ? failure.stderr : (failure.stderr?.toString() ?? ''),
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

function commandOutput(result: SupervisorDiscoveryCommandResult, file: string, args: string[]): string {
  if (result.error || result.status !== 0) {
    throw new Error(
      `Could not enumerate NanoClaw supervisors with ${file} ${args.join(' ')}: ${result.stderr || result.error?.message || String(result.status)}`,
    );
  }
  return result.stdout;
}

function command(run: NonNullable<SupervisorDiscoveryDependencies['run']>, file: string, args: string[]): string {
  return commandOutput(run(file, args), file, args);
}

function readDirectory(readDir: NonNullable<SupervisorDiscoveryDependencies['readDir']>, directory: string): string[] {
  try {
    return readDir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`Could not enumerate supervisor directory ${directory}`, { cause: error });
  }
}

function scopedInstallId(name: string, matcher: RegExp): string | null | undefined {
  const match = name.match(matcher);
  if (!match) return undefined;
  return match[1] ?? null;
}

function launchdLabelsFromDomain(source: string, domain: string): string[] {
  const lines = source.split(/\r?\n/);
  const nonEmpty = lines.map((line) => line.trim()).filter(Boolean);
  if (nonEmpty[0] !== `${domain} = {` || nonEmpty.at(-1) !== '}') {
    throw new Error(`launchd returned an incomplete ${domain} domain description`);
  }
  const serviceCountLine = nonEmpty.find((line) => line.startsWith('service count = '));
  const expectedCount = serviceCountLine?.match(/^service count = (\d+)$/)?.[1];
  if (expectedCount === undefined) throw new Error(`launchd omitted service count for ${domain}`);
  const serviceStart = lines.findIndex((line) => line.trim() === 'services = {');
  if (serviceStart < 0) throw new Error(`launchd omitted the services table for ${domain}`);

  const serviceRows: string[] = [];
  let closed = false;
  for (let index = serviceStart + 1; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (line === '}') {
      closed = true;
      break;
    }
    if (line) serviceRows.push(line);
  }
  if (!closed || serviceRows.length !== Number(expectedCount)) {
    throw new Error(
      `launchd ${domain} services table is incomplete: expected ${expectedCount}, received ${serviceRows.length}`,
    );
  }

  return serviceRows
    .map((line) => line.split(/\s+/).at(-1)?.replace(/^"|"$/g, '') ?? '')
    .filter((label) => /^(?:com\.nanoclaw|com\.pinejay)(?:\.|$)/.test(label));
}

function launchdNames(
  projectRoot: string,
  homeDir: string,
  currentLabel: string,
  currentNodePath: string | undefined,
  dependencies: SupervisorDiscoveryDependencies,
): {
  all: string[];
  additional: string[];
  definitionPaths: string[];
  managerTargets: string[];
  managerPids: Record<string, number | null>;
  managerStates: Record<string, LaunchdSupervisorManagerState>;
} {
  const run = dependencies.run ?? defaultRun;
  const readDir = dependencies.readDir ?? ((directory) => fs.readdirSync(directory));
  const realpath = dependencies.realpath ?? fs.realpathSync.native;
  const candidates = new Map<string, { filePaths: string[]; loadedDomains: Set<string>; installId: string | null }>();
  const launchdDirectories = [
    path.join(homeDir, 'Library', 'LaunchAgents'),
    dependencies.systemLaunchAgentsDir ?? '/Library/LaunchAgents',
    dependencies.systemLaunchDaemonsDir ?? '/Library/LaunchDaemons',
  ];
  for (const directory of launchdDirectories) {
    for (const name of readDirectory(readDir, directory)) {
      if (!/^(?:com\.nanoclaw|com\.pinejay)/.test(name) || !name.endsWith('.plist')) continue;
      const installId = scopedInstallId(name, LAUNCHD_FILE);
      if (installId === undefined) {
        throw new Error(`Unknown NanoClaw launchd definition name cannot be classified: ${name}`);
      }
      const label = name.slice(0, -'.plist'.length);
      const candidate = candidates.get(label) ?? { filePaths: [], loadedDomains: new Set(), installId };
      candidate.filePaths.push(path.join(directory, name));
      candidates.set(label, candidate);
    }
  }

  const uid = dependencies.uid ?? process.getuid?.();
  if (uid === undefined) throw new Error('Cannot enumerate LaunchAgents without a numeric uid');
  for (const domain of [`gui/${uid}`, `user/${uid}`, 'system']) {
    const args = ['print', domain];
    const result = run('launchctl', args);
    // SSH-only users have a user domain but no Aqua login domain. Only this
    // exact missing-GUI response proves absence; other domains still must be
    // enumerated, and every other failure remains ambiguous.
    if (
      domain === `gui/${uid}` &&
      result.status === 125 &&
      result.stdout.trim() === '' &&
      result.stderr.trim() === 'Could not print domain: 125: Domain does not support specified action'
    ) {
      continue;
    }
    const source = commandOutput(result, 'launchctl', args);
    for (const label of launchdLabelsFromDomain(source, domain)) {
      const installId = scopedInstallId(label, LAUNCHD_LABEL);
      if (installId === undefined) {
        throw new Error(`Unknown manager-visible NanoClaw launchd name cannot be classified: ${label}`);
      }
      const candidate = candidates.get(label) ?? { filePaths: [], loadedDomains: new Set(), installId };
      candidate.loadedDomains.add(domain);
      candidates.set(label, candidate);
    }
  }

  const currentInstallId = scopedInstallId(currentLabel, LAUNCHD_LABEL)!;
  const sameInstallLabels = [...candidates]
    .filter(([, candidate]) => candidate.installId === currentInstallId)
    .map(([label]) => label);
  if (sameInstallLabels.length > 1) {
    throw new Error(`Both Pinejay and legacy launchd supervisors exist for installation ${currentInstallId}`);
  }
  currentLabel = sameInstallLabels[0] ?? currentLabel;
  const currentRoot = new Set<string>(['com.nanoclaw', currentLabel]);
  const definitionPaths = new Set<string>();
  const managerTargets = new Set<string>();
  const managerPids: Record<string, number | null> = {};
  const managerStates: Record<string, LaunchdSupervisorManagerState> = {};
  for (const [label, candidate] of candidates) {
    if (label === 'com.nanoclaw' || label === 'com.pinejay') {
      throw new Error(`Legacy global ${label} launchd supervision still exists`);
    }
    if (candidate.installId === null) throw new Error(`Cannot resolve the installation id for launchd label ${label}`);
    if (candidate.filePaths.length > 1 || candidate.loadedDomains.size > 1) {
      throw new Error(`NanoClaw launchd name ${label} exists in more than one definition or manager scope`);
    }
    const fixedDefinitionPaths = [
      path.join(homeDir, 'Library', 'LaunchAgents', `${label}.plist`),
      path.join(dependencies.systemLaunchAgentsDir ?? '/Library/LaunchAgents', `${label}.plist`),
      path.join(dependencies.systemLaunchDaemonsDir ?? '/Library/LaunchDaemons', `${label}.plist`),
    ];
    const expectation: ContractExpectation = {
      definitionPaths: fixedDefinitionPaths,
      installId: candidate.installId,
      labelOrUnit: label,
      ...(label === currentLabel
        ? {
            ...(currentNodePath ? { executable: currentNodePath } : {}),
            homeDir,
          }
        : {}),
    };
    const classifications = new Set<'current-root' | 'foreign-root'>();
    let definition: LaunchdDefinitionContract | undefined;
    for (const filePath of candidate.filePaths) {
      definition = inspectLaunchdDefinition(
        command(run, 'plutil', ['-convert', 'json', '-o', '-', filePath]),
        filePath,
        expectation,
      );
      const classification =
        realpath(definition.workingDirectory) === realpath(projectRoot) ? 'current-root' : 'foreign-root';
      classifications.add(classification);
      if (classification === 'current-root') {
        definitionPaths.add(filePath);
      }
    }
    for (const domain of candidate.loadedDomains) {
      const target = `${domain}/${label}`;
      const domainDefinitionPaths =
        domain === `gui/${uid}`
          ? [fixedDefinitionPaths[0]!]
          : domain === `user/${uid}`
            ? fixedDefinitionPaths
            : [fixedDefinitionPaths[1]!, fixedDefinitionPaths[2]!];
      const manager = inspectLaunchdManager(
        command(run, 'launchctl', ['print', target]),
        { ...expectation, definitionPaths: domainDefinitionPaths },
        definition,
      );
      const classification =
        realpath(manager.workingDirectory) === realpath(projectRoot) ? 'current-root' : 'foreign-root';
      classifications.add(classification);
      if (domain === `user/${uid}` && classification === 'current-root') {
        throw new Error(
          `NanoClaw launchd job ${label} is loaded in unsupported user/${uid}; only gui/${uid} can start this checkout`,
        );
      }
      if (classification === 'current-root') {
        managerTargets.add(target);
        managerPids[target] = manager.mainPid;
        managerStates[target] = {
          mainPid: manager.mainPid,
          state: manager.state,
          lastExitCode: manager.lastExitCode,
          quiescent: manager.quiescent,
        };
      }
    }
    if (classifications.size > 1) {
      throw new Error(`NanoClaw launchd name ${label} resolves to both current and foreign checkouts`);
    }
    if (label === currentLabel && classifications.has('foreign-root')) {
      throw new Error(`Current installation launchd name ${label} belongs to another checkout`);
    }
    if (classifications.has('current-root')) currentRoot.add(label);
  }
  const all = [...currentRoot].sort();
  return {
    all,
    additional: all.filter((label) => label !== 'com.nanoclaw' && label !== currentLabel),
    definitionPaths: [...definitionPaths].sort(),
    managerTargets: [...managerTargets].sort(),
    managerPids,
    managerStates,
  };
}

function namesFromSystemctlList(source: string): string[] {
  return source
    .split(/\r?\n/)
    .map(
      (line) =>
        line
          .trim()
          .split(/\s+/)
          .find(
            (token) => token === 'nanoclaw.service' || (token.startsWith('nanoclaw-') && token.endsWith('.service')),
          ) ?? '',
    )
    .filter((name) => name === 'nanoclaw.service' || (name.startsWith('nanoclaw-') && name.endsWith('.service')));
}

function foreignSystemdUnitRunsHost(execStart: string): boolean {
  if (!execStart.trim()) return true;
  return execStart.includes('dist/index.js');
}

function systemdNames(
  projectRoot: string,
  homeDir: string,
  currentUnit: string,
  currentNodePath: string | undefined,
  dependencies: SupervisorDiscoveryDependencies,
): {
  all: string[];
  additional: string[];
  definitionPaths: string[];
  managerTargets: string[];
  managerPids: Record<string, number | null>;
  managerStates: Record<string, SystemdSupervisorManagerState>;
} {
  const run = dependencies.run ?? defaultRun;
  const readDir = dependencies.readDir ?? ((directory) => fs.readdirSync(directory));
  const readFile = dependencies.readFile ?? ((filePath) => fs.readFileSync(filePath, 'utf8'));
  const realpath = dependencies.realpath ?? fs.realpathSync.native;
  const directories: Array<{ scope: 'user' | 'system'; path: string }> = [
    { scope: 'user', path: path.join(homeDir, '.config', 'systemd', 'user') },
    { scope: 'system', path: dependencies.systemUnitDir ?? '/etc/systemd/system' },
  ];
  const candidates = new Map<
    string,
    {
      installId: string | null;
      files: string[];
      fileScopes: Set<'user' | 'system'>;
      managerScopes: Set<'user' | 'system'>;
    }
  >();
  for (const directory of directories) {
    for (const name of readDirectory(readDir, directory.path)) {
      if (name !== 'nanoclaw.service' && !(name.startsWith('nanoclaw-') && name.endsWith('.service'))) continue;
      const installId = scopedInstallId(name, SYSTEMD_UNIT);
      if (installId === undefined) {
        let execStart = '';
        try {
          execStart = readFile(path.join(directory.path, name))
            .split(/\r?\n/)
            .filter((line) => /^\s*ExecStart\s*=/.test(line))
            .join('\n');
        } catch {}
        if (foreignSystemdUnitRunsHost(execStart)) {
          throw new Error(`Unknown NanoClaw systemd unit name cannot be classified: ${name}`);
        }
        continue;
      }
      const candidate = candidates.get(name) ?? {
        installId,
        files: [],
        fileScopes: new Set(),
        managerScopes: new Set(),
      };
      candidate.files.push(path.join(directory.path, name));
      candidate.fileScopes.add(directory.scope);
      candidates.set(name, candidate);
    }
  }

  const initSystem = detectLinuxInitSystem(dependencies.readInitComm);
  if (initSystem === 'systemd') {
    for (const directory of directories) {
      const prefix = directory.scope === 'user' ? ['--user'] : [];
      for (const args of [
        [...prefix, 'list-units', '--all', '--type=service', '--no-legend', '--no-pager'],
        [...prefix, 'list-unit-files', '--type=service', '--no-legend', '--no-pager'],
      ]) {
        for (const name of namesFromSystemctlList(command(run, 'systemctl', args))) {
          const installId = scopedInstallId(name, SYSTEMD_UNIT);
          if (installId === undefined) {
            const execStart = command(run, 'systemctl', [...prefix, 'show', name, '--property=ExecStart', '--value']);
            if (foreignSystemdUnitRunsHost(execStart)) {
              throw new Error(`Unknown manager-visible NanoClaw systemd unit name cannot be classified: ${name}`);
            }
            continue;
          }
          const candidate = candidates.get(name) ?? {
            installId,
            files: [],
            fileScopes: new Set(),
            managerScopes: new Set(),
          };
          candidate.managerScopes.add(directory.scope);
          candidates.set(name, candidate);
        }
      }
    }
  }

  const currentRoot = new Set<string>(['nanoclaw.service', currentUnit]);
  const definitionPaths = new Set<string>();
  const managerTargets = new Set<string>();
  const managerPids: Record<string, number | null> = {};
  const managerStates: Record<string, SystemdSupervisorManagerState> = {};
  for (const [unitName, candidate] of candidates) {
    if (unitName === 'nanoclaw.service') {
      throw new Error('Legacy global nanoclaw.service supervision still exists');
    }
    if (candidate.installId === null)
      throw new Error(`Cannot resolve the installation id for systemd unit ${unitName}`);
    const scopes = new Set([...candidate.fileScopes, ...candidate.managerScopes]);
    if (candidate.files.length > 1 || scopes.size > 1) {
      throw new Error(`NanoClaw systemd unit ${unitName} exists in more than one definition or manager scope`);
    }
    const fixedPaths: Record<'user' | 'system', string> = {
      user: path.join(homeDir, '.config', 'systemd', 'user', unitName),
      system: path.join(dependencies.systemUnitDir ?? '/etc/systemd/system', unitName),
    };
    const expectation: ContractExpectation = {
      definitionPaths: [fixedPaths.user, fixedPaths.system],
      installId: candidate.installId,
      labelOrUnit: unitName,
      ...(unitName === currentUnit
        ? {
            ...(currentNodePath ? { executable: currentNodePath } : {}),
            homeDir,
          }
        : {}),
    };
    const classifications = new Set<'current-root' | 'foreign-root'>();
    let definition: SystemdDefinitionContract | undefined;
    for (const filePath of candidate.files) {
      const scope = filePath === fixedPaths.user ? 'user' : 'system';
      definition = inspectSystemdDefinition(readFile(filePath), filePath, { ...expectation, systemdScope: scope });
      const classification =
        realpath(definition.workingDirectory) === realpath(projectRoot) ? 'current-root' : 'foreign-root';
      classifications.add(classification);
      if (classification === 'current-root') {
        definitionPaths.add(filePath);
      }
    }
    const managerQueryScopes = initSystem === 'systemd' ? scopes : new Set<'user' | 'system'>();
    for (const scope of managerQueryScopes) {
      const prefix = scope === 'user' ? ['--user'] : [];
      const source = command(run, 'systemctl', [
        ...prefix,
        'show',
        unitName,
        ...SYSTEMD_MANAGER_PROPERTIES.map((property) => `--property=${property}`),
      ]);
      const manager = inspectSystemdManager(
        source,
        { ...expectation, definitionPaths: [fixedPaths[scope]], systemdScope: scope },
        definition,
      );
      if (!manager) continue;
      const classification =
        realpath(manager.workingDirectory) === realpath(projectRoot) ? 'current-root' : 'foreign-root';
      classifications.add(classification);
      if (classification === 'current-root') {
        const target = `${scope}/${unitName}`;
        managerTargets.add(target);
        managerPids[target] = manager.mainPid;
        managerStates[target] = {
          mainPid: manager.mainPid,
          jobId: manager.jobId,
          activeState: manager.activeState,
          subState: manager.subState,
          quiescent: manager.quiescent,
        };
      }
    }
    if (classifications.size > 1) {
      throw new Error(`NanoClaw systemd unit ${unitName} resolves to both current and foreign checkouts`);
    }
    if (unitName === currentUnit && classifications.has('foreign-root')) {
      throw new Error(`Current installation systemd unit ${unitName} belongs to another checkout`);
    }
    if (classifications.has('current-root')) currentRoot.add(unitName);
  }
  const all = [...currentRoot].sort();
  if (initSystem === 'other' && definitionPaths.size > 0) {
    throw new Error(
      `Linux PID 1 is not systemd, but a NanoClaw unit for this checkout remains on disk: ${[...definitionPaths].join(', ')}`,
    );
  }
  return {
    all,
    additional: all.filter((unit) => unit !== 'nanoclaw.service' && unit !== currentUnit),
    definitionPaths: [...definitionPaths].sort(),
    managerTargets: [...managerTargets].sort(),
    managerPids,
    managerStates,
  };
}

export function discoverProjectSupervisorNames(
  input: {
    platform: 'macos' | 'linux' | 'other';
    projectRoot: string;
    homeDir: string;
    installId: string;
    nodePath?: string;
  },
  dependencies: SupervisorDiscoveryDependencies = {},
): SupervisorDiscoveryResult {
  const currentLabel =
    input.platform === 'macos' ? launchdLabelForInstall(input.installId) : `com.nanoclaw.${input.installId}`;
  const currentUnit = `nanoclaw-${input.installId}.service`;
  if (input.platform === 'macos') {
    const launchd = launchdNames(input.projectRoot, input.homeDir, currentLabel, input.nodePath, dependencies);
    return {
      launchdLabels: launchd.all,
      systemdUnitNames: ['nanoclaw.service', currentUnit],
      additionalLaunchdLabels: launchd.additional,
      additionalSystemdUnitNames: [],
      currentRootLaunchdDefinitionPaths: launchd.definitionPaths,
      currentRootLaunchdManagerTargets: launchd.managerTargets,
      currentRootLaunchdManagerPids: launchd.managerPids,
      currentRootLaunchdManagerStates: launchd.managerStates,
      currentRootSystemdDefinitionPaths: [],
      currentRootSystemdManagerTargets: [],
      currentRootSystemdManagerPids: {},
      currentRootSystemdManagerStates: {},
    };
  }
  if (input.platform === 'linux') {
    const systemd = systemdNames(input.projectRoot, input.homeDir, currentUnit, input.nodePath, dependencies);
    return {
      launchdLabels: ['com.nanoclaw', currentLabel],
      systemdUnitNames: systemd.all,
      additionalLaunchdLabels: [],
      additionalSystemdUnitNames: systemd.additional,
      currentRootLaunchdDefinitionPaths: [],
      currentRootLaunchdManagerTargets: [],
      currentRootLaunchdManagerPids: {},
      currentRootLaunchdManagerStates: {},
      currentRootSystemdDefinitionPaths: systemd.definitionPaths,
      currentRootSystemdManagerTargets: systemd.managerTargets,
      currentRootSystemdManagerPids: systemd.managerPids,
      currentRootSystemdManagerStates: systemd.managerStates,
    };
  }
  return {
    launchdLabels: ['com.nanoclaw', currentLabel],
    systemdUnitNames: ['nanoclaw.service', currentUnit],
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
