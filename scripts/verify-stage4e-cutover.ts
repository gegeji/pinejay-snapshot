#!/usr/bin/env tsx
import { installDataDir } from '../src/shared/storage/install-paths.js';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { inspectContainerOwnership } from '../src/core/container/container-ownership.js';
import { inspectLegacyContainerOwnership } from '../src/host-runtime/control-cli.js';
import { readHostLock } from '../src/shared/host-runtime/host-lock.js';
import { readRequiredInstallId } from '../src/shared/installation/install-id.js';
import { sameHostProcessIdentity, type HostProcessIdentity } from '../src/shared/host-runtime/process-identity.js';
import {
  discoverProjectSupervisorNames,
  type SupervisorDiscoveryResult,
} from '../src/shared/host-lifecycle/supervisor-discovery.js';

const HOST_PORTS = [3000, 3001, 3010, 3200, 9877] as const;

export interface Stage4eCutoverSample {
  observedAt: string;
  readyExists: boolean;
  lockExists: boolean;
  controlSocketExists: boolean;
  expectedMaintenanceLock?: 'matches' | 'missing-or-different';
  hostProcesses: Array<{ pid: number; command: string; cwd: string | null }>;
  supervisor: SupervisorInspection;
  listeningPorts: Record<string, number[]>;
  legacyOwnership: { runtime: string[]; backing: number[] };
  installOwnership: {
    runtimeContainers: string[];
    ledgerContainers: string[];
    backingContainers: string[];
    remaining: string[];
    discoveryErrors: string[];
  };
}

export interface LaunchdSupervisorObservation {
  kind: 'launchd';
  target: string;
  loaded: boolean;
  detail: string;
}

export interface SystemdSupervisorObservation {
  kind: 'systemd-user' | 'systemd-system';
  unitName: string;
  loaded: boolean;
  loadState: string;
  activeState: string;
  subState: string;
  fragmentPath: string;
  execStart: string;
  workingDirectory: string;
  restart: string;
}

export interface SupervisorInspection {
  observations: Array<LaunchdSupervisorObservation | SystemdSupervisorObservation>;
  discoveryErrors: string[];
}

interface CutoverEvidence {
  formatVersion: 1;
  command: 'verify-stage4e-cutover' | 'verify-stage4e-scoped-zero-state';
  ok: true;
  projectRoot: string;
  gitCommit: string;
  outgoingDistState: 'present' | 'missing';
  outgoingDistSha256: string | null;
  installId: string;
  samples: [Stage4eCutoverSample, Stage4eCutoverSample];
}

interface OutgoingSourceState {
  gitCommit: string;
  distState: 'present' | 'missing';
  distSha256: string | null;
}

export interface CutoverCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type CutoverCommandRunner = (file: string, args: string[], options: { cwd?: string }) => CutoverCommandResult;

export type Stage4eSampleCollector = (
  projectRoot: string,
  installId: string,
  dependencies: Stage4eCutoverDependencies,
) => Stage4eCutoverSample;

type SupervisorNameDiscovery = (
  projectRoot: string,
  installId: string,
  platform: NodeJS.Platform,
) => Pick<SupervisorDiscoveryResult, 'launchdLabels' | 'systemdUnitNames'> &
  Partial<
    Pick<
      SupervisorDiscoveryResult,
      | 'additionalLaunchdLabels'
      | 'additionalSystemdUnitNames'
      | 'currentRootLaunchdDefinitionPaths'
      | 'currentRootLaunchdManagerTargets'
      | 'currentRootSystemdDefinitionPaths'
    >
  >;

export interface Stage4eCutoverDependencies {
  platform?: NodeJS.Platform;
  uid?: number;
  runCommand?: CutoverCommandRunner;
  sampleCollector?: Stage4eSampleCollector;
  inspectLegacyOwnership?: typeof inspectLegacyContainerOwnership;
  inspectInstallOwnership?: typeof inspectContainerOwnership;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  launchdLabel?: string;
  launchdLabels?: string[];
  systemdUnitName?: string;
  systemdUnitNames?: string[];
  discoverSupervisorNames?: SupervisorNameDiscovery;
  expectedMaintenanceIdentity?: HostProcessIdentity;
}

interface ResolvedStage4eCutoverDependencies {
  platform: NodeJS.Platform;
  uid: number | undefined;
  runCommand: CutoverCommandRunner;
  sampleCollector: Stage4eSampleCollector;
  inspectLegacyOwnership: typeof inspectLegacyContainerOwnership;
  inspectInstallOwnership: typeof inspectContainerOwnership;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  launchdLabels: string[];
  systemdUnitNames: string[];
  discoverSupervisorNames: SupervisorNameDiscovery;
  expectedMaintenanceIdentity?: HostProcessIdentity;
}

function defaultCommandRunner(file: string, args: string[], options: { cwd?: string }): CutoverCommandResult {
  const result = spawnSync(file, args, { cwd: options.cwd, encoding: 'utf8' });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    ...(result.error ? { error: result.error } : {}),
  };
}

function resolveDependencies(dependencies: Stage4eCutoverDependencies): ResolvedStage4eCutoverDependencies {
  return {
    platform: dependencies.platform ?? process.platform,
    uid: dependencies.uid ?? process.getuid?.(),
    runCommand: dependencies.runCommand ?? defaultCommandRunner,
    sampleCollector: dependencies.sampleCollector ?? collectSample,
    inspectLegacyOwnership: dependencies.inspectLegacyOwnership ?? inspectLegacyContainerOwnership,
    inspectInstallOwnership: dependencies.inspectInstallOwnership ?? inspectContainerOwnership,
    now: dependencies.now ?? (() => new Date()),
    sleep: dependencies.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    launchdLabels: dependencies.launchdLabels ?? [dependencies.launchdLabel ?? 'com.nanoclaw'],
    systemdUnitNames: dependencies.systemdUnitNames ?? [dependencies.systemdUnitName ?? 'nanoclaw.service'],
    discoverSupervisorNames:
      dependencies.discoverSupervisorNames ??
      ((projectRoot, installId, platform) =>
        discoverProjectSupervisorNames({
          platform: platform === 'darwin' ? 'macos' : platform === 'linux' ? 'linux' : 'other',
          projectRoot,
          homeDir: os.homedir(),
          installId,
        })),
    ...(dependencies.expectedMaintenanceIdentity
      ? { expectedMaintenanceIdentity: dependencies.expectedMaintenanceIdentity }
      : {}),
  };
}

function command(
  dependencies: ResolvedStage4eCutoverDependencies,
  file: string,
  args: string[],
  options: { cwd?: string; absentExitCode?: number } = {},
): string {
  const result = dependencies.runCommand(file, args, { cwd: options.cwd });
  if (result.error) throw result.error;
  if (result.status === options.absentExitCode) return '';
  if (result.status !== 0) {
    throw new Error(
      `${file} ${args.join(' ')} failed with exit ${String(result.status)}: ${(result.stderr || '').trim()}`,
    );
  }
  return result.stdout;
}

function processCwd(pid: number, dependencies: ResolvedStage4eCutoverDependencies): string | null {
  if (dependencies.platform === 'linux') {
    try {
      return fs.realpathSync(`/proc/${pid}/cwd`);
    } catch {
      return null;
    }
  }
  if (dependencies.platform === 'darwin') {
    const output = command(dependencies, 'lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
      absentExitCode: 1,
    });
    return (
      output
        .split('\n')
        .find((line) => line.startsWith('n'))
        ?.slice(1) ?? null
    );
  }
  return null;
}

export function isProjectHostProcess(commandLine: string, cwd: string | null, projectRoot: string): boolean {
  const entry = path.join(projectRoot, 'dist', 'index.js');
  return (
    /(?:^|[ /])(?:\.\/)?dist\/index\.js(?:\s|$)/.test(commandLine) &&
    (commandLine.includes(entry) || cwd === projectRoot)
  );
}

function projectHostProcesses(
  projectRoot: string,
  dependencies: ResolvedStage4eCutoverDependencies,
): Array<{ pid: number; command: string; cwd: string | null }> {
  return command(dependencies, 'ps', ['-axo', 'pid=,command='])
    .split('\n')
    .map((line) => line.trim().match(/^(\d+)\s+(.+)$/))
    .filter((match): match is RegExpMatchArray => match !== null)
    .map((match) => ({ pid: Number(match[1]), command: match[2]! }))
    .filter((row) => row.pid !== process.pid && /(?:^|[ /])(?:\.\/)?dist\/index\.js(?:\s|$)/.test(row.command))
    .map((row) => ({ ...row, cwd: processCwd(row.pid, dependencies) }))
    .filter((row) => isProjectHostProcess(row.command, row.cwd, projectRoot));
}

const SYSTEMD_PROPERTIES = [
  'LoadState',
  'ActiveState',
  'SubState',
  'FragmentPath',
  'ExecStart',
  'WorkingDirectory',
  'Restart',
] as const;

function parseSystemdProperties(source: string): Map<string, string> {
  const properties = new Map<string, string>();
  for (const line of source.split('\n')) {
    const separator = line.indexOf('=');
    if (separator <= 0) continue;
    properties.set(line.slice(0, separator), line.slice(separator + 1));
  }
  return properties;
}

function hasSystemdValue(value: string): boolean {
  const normalized = value.replace(/\s+/g, ' ').trim();
  return normalized !== '' && normalized !== '{}' && normalized !== '{ }' && normalized !== '[]';
}

function inspectSystemdScope(
  kind: 'systemd-user' | 'systemd-system',
  unitName: string,
  dependencies: ResolvedStage4eCutoverDependencies,
): { observation?: SystemdSupervisorObservation; error?: string } {
  const args = [
    ...(kind === 'systemd-user' ? ['--user'] : []),
    'show',
    unitName,
    ...SYSTEMD_PROPERTIES.map((property) => `--property=${property}`),
  ];
  const result = dependencies.runCommand('systemctl', args, {});
  if (result.error) {
    return { error: `${kind} supervision discovery failed: ${result.error.message}` };
  }
  if (result.status !== 0) {
    return {
      error: `${kind} supervision discovery failed with exit ${String(result.status)}: ${result.stderr.trim()}`,
    };
  }

  const properties = parseSystemdProperties(result.stdout);
  const missing = SYSTEMD_PROPERTIES.filter((property) => !properties.has(property));
  if (missing.length > 0) {
    return { error: `${kind} supervision discovery omitted properties: ${missing.join(', ')}` };
  }

  const emptyState = (['LoadState', 'ActiveState', 'SubState', 'Restart'] as const).filter(
    (property) => properties.get(property)!.trim() === '',
  );
  if (emptyState.length > 0) {
    return { error: `${kind} supervision discovery returned empty properties: ${emptyState.join(', ')}` };
  }

  const loadState = properties.get('LoadState')!;
  const activeState = properties.get('ActiveState')!;
  const subState = properties.get('SubState')!;
  const fragmentPath = properties.get('FragmentPath')!;
  const execStart = properties.get('ExecStart')!;
  const workingDirectory = properties.get('WorkingDirectory')!;
  const restart = properties.get('Restart')!;
  // A deleted unit file is not absence when the manager still has a cached
  // fragment or restart state. Conversely, systemctl proves a truly absent unit
  // with not-found/inactive/dead and empty definition fields.
  const loaded =
    loadState !== 'not-found' ||
    activeState !== 'inactive' ||
    subState !== 'dead' ||
    hasSystemdValue(fragmentPath) ||
    hasSystemdValue(execStart) ||
    hasSystemdValue(workingDirectory) ||
    (hasSystemdValue(restart) && restart !== 'no');

  return {
    observation: {
      kind,
      unitName,
      loaded,
      loadState,
      activeState,
      subState,
      fragmentPath,
      execStart,
      workingDirectory,
      restart,
    },
  };
}

function supervisorState(
  projectRoot: string,
  installId: string,
  dependencies: ResolvedStage4eCutoverDependencies,
): SupervisorInspection {
  const observations: SupervisorInspection['observations'] = [];
  const discoveryErrors: string[] = [];
  let discovered: ReturnType<SupervisorNameDiscovery> = {
    launchdLabels: [],
    systemdUnitNames: [],
  };
  try {
    discovered = dependencies.discoverSupervisorNames(projectRoot, installId, dependencies.platform);
    const additional = [
      ...(discovered.additionalLaunchdLabels ?? []),
      ...(discovered.additionalSystemdUnitNames ?? []),
    ];
    if (additional.length > 0) {
      discoveryErrors.push(
        `additional NanoClaw supervisor definitions still point at this checkout: ${additional.join(', ')}`,
      );
    }
    const activeDefinitions = [
      ...(discovered.currentRootLaunchdDefinitionPaths ?? []),
      ...(discovered.currentRootSystemdDefinitionPaths ?? []),
    ];
    if (activeDefinitions.length > 0) {
      discoveryErrors.push(
        `NanoClaw supervisor definition files still point at this checkout: ${activeDefinitions.join(', ')}`,
      );
    }
    const activeLaunchdManagers = discovered.currentRootLaunchdManagerTargets ?? [];
    if (activeLaunchdManagers.length > 0) {
      discoveryErrors.push(
        `NanoClaw launchd manager jobs still point at this checkout: ${activeLaunchdManagers.join(', ')}`,
      );
    }
  } catch (error) {
    discoveryErrors.push(
      `NanoClaw supervisor-name discovery failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const launchdLabels = [...new Set([...dependencies.launchdLabels, ...discovered.launchdLabels])].sort();
  const systemdUnitNames = [...new Set([...dependencies.systemdUnitNames, ...discovered.systemdUnitNames])].sort();
  if (dependencies.platform === 'darwin') {
    if (dependencies.uid === undefined) {
      discoveryErrors.push('launchd supervision discovery failed: current uid is unavailable');
      return { observations, discoveryErrors };
    }
    for (const label of launchdLabels) {
      const target = `gui/${dependencies.uid}/${label}`;
      const result = dependencies.runCommand('launchctl', ['print', target], {});
      if (result.error) {
        discoveryErrors.push(`launchd supervision discovery failed for ${target}: ${result.error.message}`);
      } else if (result.status === 0) {
        // `launchctl print` succeeds for a loaded job even while it is inactive,
        // throttled or between crash restarts. Any such cached job can race dist/.
        observations.push({ kind: 'launchd', target, loaded: true, detail: result.stdout.trim() });
      } else if (result.status === 113) {
        observations.push({ kind: 'launchd', target, loaded: false, detail: result.stderr.trim() });
      } else {
        discoveryErrors.push(
          `launchd supervision discovery failed for ${target} with exit ${String(result.status)}: ${result.stderr.trim()}`,
        );
      }
    }
    return { observations, discoveryErrors };
  }
  if (dependencies.platform !== 'linux') return { observations, discoveryErrors };

  for (const unitName of systemdUnitNames) {
    for (const kind of ['systemd-user', 'systemd-system'] as const) {
      const inspected = inspectSystemdScope(kind, unitName, dependencies);
      if (inspected.observation) observations.push(inspected.observation);
      if (inspected.error) discoveryErrors.push(inspected.error);
    }
  }
  return { observations, discoveryErrors };
}

function listeningPorts(dependencies: ResolvedStage4eCutoverDependencies): Record<string, number[]> {
  return Object.fromEntries(
    HOST_PORTS.map((port) => {
      const output = command(dependencies, 'lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
        absentExitCode: 1,
      });
      const pids = output.trim().split('\n').filter(Boolean).map(Number);
      if (pids.some((pid) => !Number.isInteger(pid) || pid <= 0)) {
        throw new Error(`lsof returned an invalid PID while checking port ${port}`);
      }
      return [String(port), [...new Set(pids)].sort((a, b) => a - b)];
    }),
  );
}

export function unresolvedCutoverResources(sample: Stage4eCutoverSample): string[] {
  const unresolved: string[] = [];
  if (sample.readyExists) unresolved.push('ready record exists');
  if (sample.controlSocketExists) unresolved.push('Host control socket exists');
  if (sample.expectedMaintenanceLock === 'missing-or-different') {
    unresolved.push('expected maintenance lock is missing or changed');
  }
  if (sample.lockExists && sample.expectedMaintenanceLock !== 'matches') unresolved.push('host lock exists');
  if (sample.hostProcesses.length > 0)
    unresolved.push(`Host processes: ${sample.hostProcesses.map((p) => p.pid).join(',')}`);
  for (const observation of sample.supervisor.observations) {
    if (observation.loaded) unresolved.push(`${observation.kind} supervision is loaded`);
  }
  unresolved.push(...sample.supervisor.discoveryErrors);
  for (const [port, pids] of Object.entries(sample.listeningPorts)) {
    if (pids.length > 0) unresolved.push(`port ${port} listeners: ${pids.join(',')}`);
  }
  if (sample.legacyOwnership.runtime.length > 0) {
    unresolved.push(`legacy runtime containers: ${sample.legacyOwnership.runtime.join(',')}`);
  }
  if (sample.legacyOwnership.backing.length > 0) {
    unresolved.push(`legacy backing helpers: ${sample.legacyOwnership.backing.join(',')}`);
  }
  if (sample.installOwnership.runtimeContainers.length > 0) {
    unresolved.push(`install-labelled containers: ${sample.installOwnership.runtimeContainers.join(',')}`);
  }
  if (sample.installOwnership.ledgerContainers.length > 0) {
    unresolved.push(`recorded container names: ${sample.installOwnership.ledgerContainers.join(',')}`);
  }
  if (sample.installOwnership.backingContainers.length > 0) {
    unresolved.push(`install backing helpers: ${sample.installOwnership.backingContainers.join(',')}`);
  }
  if (sample.installOwnership.remaining.length > 0) {
    unresolved.push(`remaining owned containers: ${sample.installOwnership.remaining.join(',')}`);
  }
  unresolved.push(...sample.installOwnership.discoveryErrors);
  return unresolved;
}

export function collectSample(
  projectRoot: string,
  installId: string,
  dependencyOverrides: Stage4eCutoverDependencies = {},
): Stage4eCutoverSample {
  const dependencies = resolveDependencies(dependencyOverrides);
  const dataDir = installDataDir(projectRoot);
  const lockDir = path.join(dataDir, 'host-runtime.lock');
  const lockExists = fs.existsSync(lockDir);
  const expectedMaintenanceLock = dependencies.expectedMaintenanceIdentity
    ? (() => {
        const observed = readHostLock(lockDir);
        return observed && sameHostProcessIdentity(observed, dependencies.expectedMaintenanceIdentity)
          ? ('matches' as const)
          : ('missing-or-different' as const);
      })()
    : undefined;
  return {
    observedAt: dependencies.now().toISOString(),
    readyExists: fs.existsSync(path.join(dataDir, 'host-ready.json')),
    lockExists,
    controlSocketExists: fs.existsSync(path.join(lockDir, 'control.sock')),
    ...(expectedMaintenanceLock ? { expectedMaintenanceLock } : {}),
    hostProcesses: projectHostProcesses(projectRoot, dependencies),
    supervisor: supervisorState(projectRoot, installId, dependencies),
    listeningPorts: listeningPorts(dependencies),
    legacyOwnership: dependencies.inspectLegacyOwnership(projectRoot),
    installOwnership: dependencies.inspectInstallOwnership({
      installId,
      ledgerPath: path.join(dataDir, 'started-containers.json'),
    }),
  };
}

function fileSha256(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function writeEvidence(filePath: string, evidence: CutoverEvidence): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, filePath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function outgoingSourceState(
  root: string,
  outgoingEntry: string,
  dependencies: ResolvedStage4eCutoverDependencies,
): OutgoingSourceState {
  const distState = fs.existsSync(outgoingEntry) ? 'present' : 'missing';
  return {
    gitCommit: command(dependencies, 'git', ['rev-parse', 'HEAD'], { cwd: root }).trim(),
    distState,
    distSha256: distState === 'present' ? fileSha256(outgoingEntry) : null,
  };
}

function valueAfter(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
  return value;
}

export async function verifyStage4eCutover(
  projectRoot: string,
  evidencePath = path.join(installDataDir(projectRoot), 'migrations', 'stage4e-cutover-evidence.json'),
  pauseMs = 250,
  dependencyOverrides: Stage4eCutoverDependencies = {},
): Promise<CutoverEvidence> {
  return verifyStage4eTransition('cutover', projectRoot, evidencePath, pauseMs, dependencyOverrides);
}

export async function verifyStage4eScopedZeroState(
  projectRoot: string,
  evidencePath = path.join(installDataDir(projectRoot), 'migrations', 'stage4e-scoped-zero-state-evidence.json'),
  pauseMs = 250,
  dependencyOverrides: Stage4eCutoverDependencies = {},
): Promise<CutoverEvidence> {
  return verifyStage4eTransition('scoped-zero-state', projectRoot, evidencePath, pauseMs, dependencyOverrides);
}

export async function verifyStage4eRollbackUnderLease(
  projectRoot: string,
  maintenanceIdentity: HostProcessIdentity,
  pauseMs = 250,
  dependencyOverrides: Stage4eCutoverDependencies = {},
): Promise<[Stage4eCutoverSample, Stage4eCutoverSample]> {
  const root = path.resolve(projectRoot);
  const installId = readRequiredInstallId(path.join(installDataDir(root), 'install-id'));
  if (maintenanceIdentity.installId !== installId) {
    throw new Error('Rollback maintenance lock belongs to a different installation');
  }
  const dependencies = resolveDependencies({
    ...dependencyOverrides,
    launchdLabels: ['com.nanoclaw', `com.nanoclaw.${installId}`],
    systemdUnitNames: ['nanoclaw.service', `nanoclaw-${installId}.service`],
    expectedMaintenanceIdentity: maintenanceIdentity,
  });
  const outgoingEntry = path.join(root, 'dist', 'index.js');
  const sourceBefore = outgoingSourceState(root, outgoingEntry, dependencies);
  const first = dependencies.sampleCollector(root, installId, dependencies);
  await dependencies.sleep(pauseMs);
  const second = dependencies.sampleCollector(root, installId, dependencies);
  const unresolved = [first, second].flatMap((sample, index) =>
    unresolvedCutoverResources(sample).map((item) => `sample ${index + 1}: ${item}`),
  );
  if (unresolved.length > 0) {
    throw new Error(`Stage 4e rollback is not safe:\n${unresolved.map((item) => `- ${item}`).join('\n')}`);
  }
  const sourceAfter = outgoingSourceState(root, outgoingEntry, dependencies);
  if (
    sourceBefore.gitCommit !== sourceAfter.gitCommit ||
    sourceBefore.distState !== sourceAfter.distState ||
    sourceBefore.distSha256 !== sourceAfter.distSha256
  ) {
    throw new Error('Outgoing source or dist changed while the rollback samples were collected');
  }
  return [first, second];
}

async function verifyStage4eTransition(
  direction: 'cutover' | 'scoped-zero-state',
  projectRoot: string,
  evidencePath: string,
  pauseMs: number,
  dependencyOverrides: Stage4eCutoverDependencies,
): Promise<CutoverEvidence> {
  const root = path.resolve(projectRoot);
  const installId = readRequiredInstallId(path.join(installDataDir(root), 'install-id'));
  const dependencies = resolveDependencies(
    direction === 'scoped-zero-state'
      ? {
          ...dependencyOverrides,
          launchdLabel: `com.nanoclaw.${installId}`,
          systemdUnitName: `nanoclaw-${installId}.service`,
        }
      : dependencyOverrides,
  );
  const outgoingEntry = path.join(root, 'dist', 'index.js');
  const resolvedEvidencePath = path.resolve(evidencePath);
  fs.rmSync(resolvedEvidencePath, { force: true });
  const sourceBefore = outgoingSourceState(root, outgoingEntry, dependencies);

  const first = dependencies.sampleCollector(root, installId, dependencies);
  await dependencies.sleep(pauseMs);
  const second = dependencies.sampleCollector(root, installId, dependencies);
  const unresolved = [first, second].flatMap((sample, index) =>
    unresolvedCutoverResources(sample).map((item) => `sample ${index + 1}: ${item}`),
  );
  if (unresolved.length > 0) {
    throw new Error(`Stage 4e ${direction} is not safe:\n${unresolved.map((item) => `- ${item}`).join('\n')}`);
  }
  const sourceAfter = outgoingSourceState(root, outgoingEntry, dependencies);
  if (
    sourceBefore.gitCommit !== sourceAfter.gitCommit ||
    sourceBefore.distState !== sourceAfter.distState ||
    sourceBefore.distSha256 !== sourceAfter.distSha256
  ) {
    throw new Error('Outgoing source or dist changed while the two stopped-state samples were collected');
  }

  const evidence: CutoverEvidence = {
    formatVersion: 1,
    command: direction === 'cutover' ? 'verify-stage4e-cutover' : 'verify-stage4e-scoped-zero-state',
    ok: true,
    projectRoot: root,
    gitCommit: sourceBefore.gitCommit,
    outgoingDistState: sourceBefore.distState,
    outgoingDistSha256: sourceBefore.distSha256,
    installId,
    samples: [first, second],
  };
  writeEvidence(resolvedEvidencePath, evidence);
  return evidence;
}

async function main(argv = process.argv.slice(2)): Promise<void> {
  const projectRoot = valueAfter(argv, '--project-root') ?? process.cwd();
  const evidencePath = valueAfter(argv, '--evidence-path');
  const unknown = argv.filter(
    (arg, index) =>
      arg !== '--json' &&
      arg !== '--project-root' &&
      arg !== '--evidence-path' &&
      arg !== '--scoped-supervisors' &&
      argv[index - 1] !== '--project-root' &&
      argv[index - 1] !== '--evidence-path',
  );
  if (unknown.length > 0) throw new Error(`Unknown argument: ${unknown[0]}`);
  const evidence = argv.includes('--scoped-supervisors')
    ? await verifyStage4eScopedZeroState(projectRoot, evidencePath)
    : await verifyStage4eCutover(projectRoot, evidencePath);
  process.stdout.write(`${JSON.stringify(evidence)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
