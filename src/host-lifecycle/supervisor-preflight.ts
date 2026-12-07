import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isCanonicalInstallId, readRequiredInstallId } from '../shared/installation/install-id.js';
import { installDataDir } from '../shared/storage/install-paths.js';
import { findAutostartDisabledMarker } from '../shared/host-lifecycle/autostart-marker.js';
import {
  discoverProjectSupervisorNames,
  launchdLabelForInstall,
  type LaunchdSupervisorManagerState,
  type SupervisorDiscoveryResult,
  type SystemdSupervisorManagerState,
} from '../shared/host-lifecycle/supervisor-discovery.js';

export type SupervisorStartDecision =
  'none' | 'launchd-loaded' | 'launchd-unloaded' | 'systemd-user' | 'systemd-system';

export interface SupervisorPreflightDependencies {
  platform?: NodeJS.Platform;
  homeDir?: string;
  nodePath?: string;
  uid?: number;
  forceAutostart?: boolean;
  expectedInstallId?: string;
  discover?: typeof discoverProjectSupervisorNames;
}

function readBoundInstallId(projectRoot: string, expectedInstallId?: string): string {
  const installId = readRequiredInstallId(path.join(installDataDir(projectRoot), 'install-id'));
  if (expectedInstallId !== undefined && installId !== expectedInstallId) {
    throw new Error(`NanoClaw installation id changed during supervisor preflight (expected ${expectedInstallId})`);
  }
  return installId;
}

export function verifyNoAdditionalProjectSupervisors(
  projectRoot: string,
  dependencies: SupervisorPreflightDependencies = {},
): SupervisorDiscoveryResult {
  const resolvedRoot = path.resolve(projectRoot);
  const installId = readBoundInstallId(resolvedRoot, dependencies.expectedInstallId);
  const platform = dependencies.platform ?? process.platform;
  const result = (dependencies.discover ?? discoverProjectSupervisorNames)({
    platform: platform === 'darwin' ? 'macos' : platform === 'linux' ? 'linux' : 'other',
    projectRoot: resolvedRoot,
    homeDir: dependencies.homeDir ?? os.homedir(),
    installId,
    ...(dependencies.nodePath ? { nodePath: dependencies.nodePath } : {}),
  });
  assertNoAdditionalProjectSupervisors(result);
  return result;
}

function assertNoAdditionalProjectSupervisors(result: SupervisorDiscoveryResult): void {
  const unexpected = [...result.additionalLaunchdLabels, ...result.additionalSystemdUnitNames];
  if (unexpected.length > 0) {
    throw new Error(
      `Additional NanoClaw supervisor definitions still point at this checkout: ${unexpected.join(', ')}`,
    );
  }
}

interface SupervisorStartState {
  installId: string;
  decision: SupervisorStartDecision;
  managerPid: number | null;
}

function managerPidForTarget(pids: Record<string, number | null>, target: string, description: string): number | null {
  if (!Object.hasOwn(pids, target)) {
    throw new Error(`${description} did not report whether its manager process is running`);
  }
  return pids[target] ?? null;
}

function exactStartState(
  installId: string,
  result: SupervisorDiscoveryResult,
  dependencies: SupervisorPreflightDependencies,
): SupervisorStartState {
  const platform = dependencies.platform ?? process.platform;
  const homeDir = dependencies.homeDir ?? os.homedir();

  if (platform === 'darwin') {
    const uid = dependencies.uid ?? process.getuid?.();
    if (uid === undefined) throw new Error('Cannot verify launchd scopes without a numeric uid');
    const label = launchdLabelForInstall(installId, result);
    const expectedDefinition = path.join(homeDir, 'Library', 'LaunchAgents', `${label}.plist`);
    const expectedTarget = `gui/${uid}/${label}`;
    const unexpected = [
      ...result.currentRootLaunchdDefinitionPaths.filter((filePath) => filePath !== expectedDefinition),
      ...result.currentRootLaunchdManagerTargets.filter((target) => target !== expectedTarget),
    ];
    if (unexpected.length > 0) {
      throw new Error(`NanoClaw launchd supervision exists outside the supported user scope: ${unexpected.join(', ')}`);
    }
    const hasDefinition = result.currentRootLaunchdDefinitionPaths.includes(expectedDefinition);
    const hasManager = result.currentRootLaunchdManagerTargets.includes(expectedTarget);
    if (!hasDefinition && hasManager) {
      throw new Error('launchd has an owned NanoClaw job loaded without its fixed on-disk LaunchAgent definition');
    }
    const forceAutostart = dependencies.forceAutostart ?? process.env.NANOCLAW_FORCE_AUTOSTART === '1';
    if (!forceAutostart && (hasDefinition || hasManager)) {
      throw new Error(
        'launchd autostart is disabled by default, but an owned LaunchAgent definition or loaded job remains; run setup to park it or explicitly set NANOCLAW_FORCE_AUTOSTART=1',
      );
    }
    if (!hasDefinition) return { installId, decision: 'none', managerPid: null };
    return hasManager
      ? {
          installId,
          decision: 'launchd-loaded',
          managerPid: managerPidForTarget(result.currentRootLaunchdManagerPids, expectedTarget, 'launchd'),
        }
      : { installId, decision: 'launchd-unloaded', managerPid: null };
  }

  if (platform === 'linux') {
    const unitName = `nanoclaw-${installId}.service`;
    const expected = {
      user: {
        definition: path.join(homeDir, '.config', 'systemd', 'user', unitName),
        manager: `user/${unitName}`,
      },
      system: {
        definition: path.join('/etc/systemd/system', unitName),
        manager: `system/${unitName}`,
      },
    } as const;
    const unexpected = [
      ...result.currentRootSystemdDefinitionPaths.filter(
        (filePath) => filePath !== expected.user.definition && filePath !== expected.system.definition,
      ),
      ...result.currentRootSystemdManagerTargets.filter(
        (target) => target !== expected.user.manager && target !== expected.system.manager,
      ),
    ];
    if (unexpected.length > 0) {
      throw new Error(`NanoClaw systemd supervision exists outside the fixed unit paths: ${unexpected.join(', ')}`);
    }
    const scopes = (['user', 'system'] as const).filter((scope) => {
      const hasDefinition = result.currentRootSystemdDefinitionPaths.includes(expected[scope].definition);
      const hasManager = result.currentRootSystemdManagerTargets.includes(expected[scope].manager);
      if (hasDefinition !== hasManager) {
        throw new Error(
          `${scope} ${unitName} must exist both on disk and in the systemd manager before it can start NanoClaw`,
        );
      }
      return hasDefinition;
    });
    if (scopes.length > 1) throw new Error(`Both user and system ${unitName} supervise this checkout`);
    if (scopes.length === 0) return { installId, decision: 'none', managerPid: null };
    const scope = scopes[0]!;
    return {
      installId,
      decision: scope === 'user' ? 'systemd-user' : 'systemd-system',
      managerPid: managerPidForTarget(result.currentRootSystemdManagerPids, expected[scope].manager, 'systemd'),
    };
  }

  return { installId, decision: 'none', managerPid: null };
}

export function resolveSupervisorStartDecision(
  projectRoot: string,
  nodePath: string,
  dependencies: SupervisorPreflightDependencies = {},
): SupervisorStartState & { result: SupervisorDiscoveryResult } {
  const resolvedRoot = path.resolve(projectRoot);
  const installId = readBoundInstallId(resolvedRoot, dependencies.expectedInstallId);
  const boundDependencies = { ...dependencies, nodePath, expectedInstallId: installId };
  const result = verifyNoAdditionalProjectSupervisors(resolvedRoot, boundDependencies);
  readBoundInstallId(resolvedRoot, installId);
  return { ...exactStartState(installId, result, boundDependencies), result };
}

export function resolveSupervisorCleanupState(
  projectRoot: string,
  nodePath: string,
  cleanupInstallId: string,
  dependencies: SupervisorPreflightDependencies = {},
): SupervisorStartState & {
  result: SupervisorDiscoveryResult;
  runningManagerPids: number[];
  nonQuiescentManagerCount: number;
  additionalSupervisorCount: number;
} {
  if (!isCanonicalInstallId(cleanupInstallId)) {
    throw new Error('--cleanup-install-id must be a canonical lowercase UUID');
  }
  const resolvedRoot = path.resolve(projectRoot);
  const platform = dependencies.platform ?? process.platform;
  const homeDir = dependencies.homeDir ?? os.homedir();
  const boundDependencies = { ...dependencies, nodePath };
  const result = (dependencies.discover ?? discoverProjectSupervisorNames)({
    platform: platform === 'darwin' ? 'macos' : platform === 'linux' ? 'linux' : 'other',
    projectRoot: resolvedRoot,
    homeDir,
    installId: cleanupInstallId,
    nodePath,
  });
  const label =
    platform === 'darwin' ? launchdLabelForInstall(cleanupInstallId, result) : `com.nanoclaw.${cleanupInstallId}`;
  const unit = `nanoclaw-${cleanupInstallId}.service`;
  const exactResult: SupervisorDiscoveryResult = {
    ...result,
    currentRootLaunchdDefinitionPaths: result.currentRootLaunchdDefinitionPaths.filter(
      (filePath) => path.basename(filePath) === `${label}.plist`,
    ),
    currentRootLaunchdManagerTargets: result.currentRootLaunchdManagerTargets.filter((target) =>
      target.endsWith(`/${label}`),
    ),
    currentRootLaunchdManagerPids: Object.fromEntries(
      Object.entries(result.currentRootLaunchdManagerPids).filter(([target]) => target.endsWith(`/${label}`)),
    ),
    currentRootLaunchdManagerStates: Object.fromEntries(
      Object.entries(result.currentRootLaunchdManagerStates).filter(([target]) => target.endsWith(`/${label}`)),
    ),
    currentRootSystemdDefinitionPaths: result.currentRootSystemdDefinitionPaths.filter(
      (filePath) => path.basename(filePath) === unit,
    ),
    currentRootSystemdManagerTargets: result.currentRootSystemdManagerTargets.filter((target) =>
      target.endsWith(`/${unit}`),
    ),
    currentRootSystemdManagerPids: Object.fromEntries(
      Object.entries(result.currentRootSystemdManagerPids).filter(([target]) => target.endsWith(`/${unit}`)),
    ),
    currentRootSystemdManagerStates: Object.fromEntries(
      Object.entries(result.currentRootSystemdManagerStates).filter(([target]) => target.endsWith(`/${unit}`)),
    ),
  };
  const launchdManagerStates = managerStatesForTargets(
    result.currentRootLaunchdManagerTargets,
    result.currentRootLaunchdManagerPids,
    result.currentRootLaunchdManagerStates,
    'launchd',
  );
  const systemdManagerStates = managerStatesForTargets(
    result.currentRootSystemdManagerTargets,
    result.currentRootSystemdManagerPids,
    result.currentRootSystemdManagerStates,
    'systemd',
  );
  const managerStates = [...launchdManagerStates, ...systemdManagerStates];
  const runningManagerPids = managerStates
    .map((state) => state.mainPid)
    .filter((pid): pid is number => pid !== null && pid > 0);
  return {
    ...exactStartState(cleanupInstallId, exactResult, boundDependencies),
    result,
    runningManagerPids,
    nonQuiescentManagerCount: managerStates.filter((state) => !state.quiescent).length,
    additionalSupervisorCount: result.additionalLaunchdLabels.length + result.additionalSystemdUnitNames.length,
  };
}

function managerStatesForTargets<T extends LaunchdSupervisorManagerState | SystemdSupervisorManagerState>(
  targets: string[],
  pids: Record<string, number | null>,
  states: Record<string, T>,
  description: string,
): T[] {
  const targetSet = new Set(targets);
  const extraPids = Object.keys(pids).filter((target) => !targetSet.has(target));
  const extraStates = Object.keys(states).filter((target) => !targetSet.has(target));
  if (extraPids.length > 0 || extraStates.length > 0) {
    throw new Error(
      `${description} reported manager process or lifecycle state without a discovered target: ${[...extraPids, ...extraStates].join(', ')}`,
    );
  }
  return targets.map((target) => {
    if (!Object.hasOwn(pids, target) || !Object.hasOwn(states, target)) {
      throw new Error(`${description} did not report complete manager process and lifecycle state for ${target}`);
    }
    const state = states[target]!;
    if (state.mainPid !== pids[target]) {
      throw new Error(`${description} reported inconsistent manager process state for ${target}`);
    }
    const derivedQuiescent =
      'state' in state
        ? state.state === 'not running' && state.lastExitCode === 0
        : state.activeState === 'inactive' && state.subState === 'dead' && state.jobId === null;
    if (state.quiescent !== derivedQuiescent) {
      throw new Error(`${description} reported inconsistent manager quiescence for ${target}`);
    }
    return state;
  });
}

export interface SupervisorLifecyclePreflight {
  installId: string;
  startDecision: SupervisorStartDecision;
  managerPid: number | null;
  autostartDisabledMarker: string | null;
}

export function inspectSupervisorLifecycle(
  projectRoot: string,
  nodePath: string,
  dependencies: SupervisorPreflightDependencies = {},
): SupervisorLifecyclePreflight {
  const inspected = inspectSupervisorLifecycleWithDiscovery(projectRoot, nodePath, dependencies);
  return {
    installId: inspected.installId,
    startDecision: inspected.startDecision,
    managerPid: inspected.managerPid,
    autostartDisabledMarker: inspected.autostartDisabledMarker,
  };
}

function inspectSupervisorLifecycleWithDiscovery(
  projectRoot: string,
  nodePath: string,
  dependencies: SupervisorPreflightDependencies = {},
): SupervisorLifecyclePreflight & { result: SupervisorDiscoveryResult } {
  const resolved = resolveSupervisorStartDecision(projectRoot, nodePath, dependencies);
  const homeDir = dependencies.homeDir ?? os.homedir();
  return {
    installId: resolved.installId,
    startDecision: resolved.decision,
    managerPid: resolved.managerPid,
    autostartDisabledMarker: findAutostartDisabledMarker(homeDir),
    result: resolved.result,
  };
}

interface ParsedArgs {
  projectRoot: string;
  nodePath?: string;
  expectedInstallId?: string;
  json: boolean;
  printAutostartMarker: boolean;
  printInstallId: boolean;
  printLaunchdLabel: boolean;
  printStartDecision: boolean;
  printStartState: boolean;
  printCleanupState: boolean;
  cleanupInstallId?: string;
}

function parseArgs(argv: string[]): ParsedArgs {
  let projectRoot = process.cwd();
  let nodePath: string | undefined;
  let expectedInstallId: string | undefined;
  let json = false;
  let printAutostartMarker = false;
  let printInstallId = false;
  let printLaunchdLabel = false;
  let printStartDecision = false;
  let printStartState = false;
  let printCleanupState = false;
  let cleanupInstallId: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--print-autostart-marker') {
      printAutostartMarker = true;
      continue;
    }
    if (arg === '--print-install-id') {
      printInstallId = true;
      continue;
    }
    if (arg === '--print-launchd-label') {
      printLaunchdLabel = true;
      continue;
    }
    if (arg === '--print-start-decision') {
      printStartDecision = true;
      continue;
    }
    if (arg === '--print-start-state') {
      printStartState = true;
      continue;
    }
    if (arg === '--print-cleanup-state') {
      printCleanupState = true;
      continue;
    }
    if (
      arg === '--project-root' ||
      arg === '--node-path' ||
      arg === '--expected-install-id' ||
      arg === '--cleanup-install-id'
    ) {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      if (arg === '--project-root') projectRoot = value;
      else if (arg === '--node-path') nodePath = value;
      else if (arg === '--expected-install-id') expectedInstallId = value;
      else cleanupInstallId = value;
      index += 1;
      continue;
    }
    throw new Error(`Unexpected argument: ${arg}`);
  }
  if ((printStartDecision || printStartState || printCleanupState || printLaunchdLabel) && !nodePath) {
    throw new Error('--node-path is required with start-state output');
  }
  if ([printStartDecision, printStartState, printCleanupState, printLaunchdLabel].filter(Boolean).length > 1) {
    throw new Error('Choose only one start-state output format');
  }
  if (
    printInstallId &&
    (json ||
      printAutostartMarker ||
      printStartDecision ||
      printStartState ||
      printCleanupState ||
      printLaunchdLabel ||
      cleanupInstallId)
  ) {
    throw new Error('--print-install-id must be used as the only output mode');
  }
  if (printCleanupState !== (cleanupInstallId !== undefined)) {
    throw new Error('--print-cleanup-state and --cleanup-install-id must be provided together');
  }
  return {
    projectRoot,
    ...(nodePath ? { nodePath } : {}),
    ...(expectedInstallId ? { expectedInstallId } : {}),
    json,
    printAutostartMarker,
    printInstallId,
    printLaunchdLabel,
    printStartDecision,
    printStartState,
    printCleanupState,
    ...(cleanupInstallId ? { cleanupInstallId } : {}),
  };
}

export function main(argv = process.argv.slice(2)): number {
  let json = argv.includes('--json');
  try {
    const parsed = parseArgs(argv);
    json = parsed.json;
    const resolvedRoot = path.resolve(parsed.projectRoot);
    if (parsed.printInstallId) {
      process.stdout.write(`${readBoundInstallId(resolvedRoot, parsed.expectedInstallId)}\n`);
      return 0;
    }
    const dependencies = {
      ...(parsed.nodePath ? { nodePath: parsed.nodePath } : {}),
      ...(parsed.expectedInstallId ? { expectedInstallId: parsed.expectedInstallId } : {}),
    };
    const cleanupState =
      parsed.nodePath && parsed.cleanupInstallId
        ? resolveSupervisorCleanupState(resolvedRoot, parsed.nodePath, parsed.cleanupInstallId, dependencies)
        : undefined;
    const resolved = cleanupState
      ? {
          result: cleanupState.result,
          startDecision: cleanupState.decision,
          managerPid: cleanupState.managerPid,
          installId: cleanupState.installId,
          autostartDisabledMarker: null,
        }
      : parsed.nodePath
        ? inspectSupervisorLifecycleWithDiscovery(resolvedRoot, parsed.nodePath, dependencies)
        : {
            result: verifyNoAdditionalProjectSupervisors(resolvedRoot, dependencies),
            startDecision: undefined,
            managerPid: undefined,
            installId: readBoundInstallId(resolvedRoot, parsed.expectedInstallId),
            autostartDisabledMarker: parsed.printAutostartMarker ? findAutostartDisabledMarker(os.homedir()) : null,
          };
    const result = resolved.result;
    const state =
      resolved.startDecision === undefined
        ? exactStartState(resolved.installId, result, dependencies)
        : { installId: resolved.installId, decision: resolved.startDecision, managerPid: resolved.managerPid ?? null };
    const marker = parsed.printAutostartMarker ? resolved.autostartDisabledMarker : null;
    const body = {
      ok: true,
      command: 'verify-supervisors',
      installId: state.installId,
      startDecision: state.decision,
      managerPid: state.managerPid,
      autostartDisabledMarker: marker,
      ...result,
    };
    if (json) process.stdout.write(`${JSON.stringify(body)}\n`);
    else if (parsed.printLaunchdLabel) process.stdout.write(`${launchdLabelForInstall(state.installId, result)}\n`);
    else if (parsed.printCleanupState) {
      process.stdout.write(
        `${state.installId}:${state.decision}:${state.managerPid ?? 0}:${cleanupState?.runningManagerPids.length ?? 0}:${cleanupState?.nonQuiescentManagerCount ?? 0}:${cleanupState?.additionalSupervisorCount ?? 0}\n`,
      );
    } else if (parsed.printStartState) {
      process.stdout.write(`${state.installId}:${state.decision}:${state.managerPid ?? 0}\n`);
    } else if (parsed.printStartDecision) process.stdout.write(`${state.decision}\n`);
    else if (parsed.printAutostartMarker) process.stdout.write(marker ? `${marker}\n` : '');
    else process.stdout.write('NanoClaw supervisor ownership is unambiguous.\n');
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, command: 'verify-supervisors', error: message })}\n`);
    else process.stderr.write(`${message}\n`);
    return 1;
  }
}

function invokedAsMain(): boolean {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    return fs.realpathSync(invoked) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedAsMain()) {
  process.exitCode = main();
}
