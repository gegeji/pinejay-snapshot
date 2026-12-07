import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { verifyStage4eRollbackUnderLease } from '../verify-stage4e-cutover.js';
import { neutralizeStage4eSupervisorForRollback } from '../../setup/service.js';
import { readRequiredInstallId } from '../../src/shared/installation/install-id.js';
import {
  assertNoExternalCheckoutFilters,
  canonicalGitContext,
  safeGitOutput,
  safeGitWrite,
} from '../../src/shared/host-runtime/git-checkout-safety.js';
import {
  acquireProtectedHostMaintenanceLease,
  type HostMaintenanceLease,
} from '../../src/shared/host-runtime/maintenance-lock.js';
import {
  ordinarySingletonFile,
  sanitizedMaintenanceEnvironment,
} from '../../src/shared/host-runtime/maintenance-command.js';
import { trustedPnpmInvocation } from '../../src/shared/host-runtime/trusted-package-manager.js';
import { observeProcessGroupExcept, observeProcessGroupId } from '../../src/shared/host-runtime/process-identity.js';
import {
  assertStage4eRollbackCommandShapes,
  type RollbackCommandVector,
} from '../../src/shared/host-runtime/rollback-command.js';
import { resolveCanonicalCheckout } from '../../src/shared/workflow/canonical.js';
import { CANONICAL_BRANCH } from '../../src/shared/workflow/types.js';

export interface Stage4eRollbackResult {
  supervisor: ReturnType<typeof neutralizeStage4eSupervisorForRollback>;
}

export interface Stage4eRollbackDependencies {
  assertInvocationContext?: (projectRoot: string) => void;
  assertCodeTarget?: (projectRoot: string, commit: string) => void;
  assertCleanWorktree?: (projectRoot: string, incoming: string) => void;
  assertRollbackCheckout?: (projectRoot: string, commit: string) => void;
  establishPrivateGroupBaseline?: () => number[];
  waitForStopChildren?: (baselinePids: number[]) => void;
  stopHost?: (projectRoot: string) => void;
  acquireLease?: (projectRoot: string) => HostMaintenanceLease;
  neutralizeSupervisor?: typeof neutralizeStage4eSupervisorForRollback;
  verifyZeroState?: (projectRoot: string, lease: HostMaintenanceLease) => Promise<void>;
  runCommand?: (command: RollbackCommandVector, projectRoot: string) => void;
  readInstallId?: (projectRoot: string) => string;
  platform?: 'macos' | 'linux' | 'other';
  homeDir?: string;
  nodePath?: string;
}

const groupWaitArray = new Int32Array(new SharedArrayBuffer(4));

function establishPrivateGroupBaseline(): number[] {
  const group = observeProcessGroupId(process.pid);
  if (group.status !== 'running' || group.processGroupId !== process.pid) {
    throw new Error('Stage 4e rollback worker must own a private operating-system process group');
  }
  const baseline = observeProcessGroupExcept(group.processGroupId, []);
  if (baseline.status !== 'running' || !baseline.pids?.includes(process.pid)) {
    throw new Error(
      baseline.status === 'unknown'
        ? `Cannot enumerate rollback process group: ${baseline.error}`
        : 'Rollback process group does not contain its worker',
    );
  }
  return [...new Set(baseline.pids)].sort((left, right) => left - right);
}

function waitForStopChildren(baselinePids: number[]): void {
  let emptySamples = 0;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const remaining = observeProcessGroupExcept(process.pid, baselinePids);
    if (remaining.status === 'unknown') {
      throw new Error(`Cannot prove outgoing stop children exited: ${remaining.error}`);
    }
    if (remaining.status === 'missing') {
      emptySamples += 1;
      if (emptySamples === 2) return;
    } else {
      emptySamples = 0;
    }
    if (attempt < 39) Atomics.wait(groupWaitArray, 0, 0, 25);
  }
  throw new Error('Outgoing stop left a child process alive in the rollback process group');
}

export function runFixedRollbackCommand(command: RollbackCommandVector, projectRoot: string): void {
  let invocation: { command: string; args: string[] };
  if (command.length === 2 && command[0] === 'bash' && path.resolve(command[1]) === path.join(projectRoot, 'stop.sh')) {
    invocation = {
      command: '/bin/bash',
      args: [ordinarySingletonFile(path.join(projectRoot, 'stop.sh'), 'Rollback stop script')],
    };
  } else if (command[0] === 'git') {
    const context = canonicalGitContext(projectRoot);
    safeGitWrite(context, command.slice(3));
    return;
  } else if (command.length === 1 && command[0] === 'build') {
    invocation = trustedPnpmInvocation(['run', 'build']);
  } else {
    throw new Error(`Unsupported fixed rollback command: ${command.join(' ')}`);
  }
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: projectRoot,
    env: sanitizedMaintenanceEnvironment(),
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command[0]} exited with ${String(result.status)}${result.signal ? ` (${result.signal})` : ''}`);
  }
}

function currentPlatform(): 'macos' | 'linux' | 'other' {
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'linux') return 'linux';
  return 'other';
}

function assertInvocationContext(projectRoot: string): void {
  const context = canonicalGitContext(projectRoot);
  const canonical = resolveCanonicalCheckout();
  if (canonical === null || context.projectRoot !== canonical || path.resolve(projectRoot) !== canonical) {
    throw new Error(`Stage 4e rollback worker must run from the declared canonical checkout (${String(canonical)})`);
  }
  if (safeGitOutput(context, ['symbolic-ref', '--short', 'HEAD']) !== CANONICAL_BRANCH) {
    throw new Error(`Stage 4e rollback worker must begin on ${CANONICAL_BRANCH}`);
  }
}

function assertCodeTarget(projectRoot: string, commit: string): void {
  if (commit === '0'.repeat(40)) throw new Error('Historical rollback is unavailable in a source snapshot');
  const context = canonicalGitContext(projectRoot);
  if (safeGitOutput(context, ['rev-parse', '--verify', `${commit}^{commit}`]) !== commit) {
    throw new Error('Stage 4e rollback target must resolve to the supplied full commit');
  }
  try {
    safeGitWrite(context, ['merge-base', '--is-ancestor', commit, 'HEAD']);
  } catch {
    throw new Error('Stage 4e rollback target must be an ancestor of the current HEAD');
  }
}

export function assertCleanRollbackWorktree(projectRoot: string, incoming?: string): void {
  const context = canonicalGitContext(projectRoot);
  const outgoing = safeGitOutput(context, ['rev-parse', '--verify', 'HEAD^{commit}']);
  assertNoExternalCheckoutFilters(context, outgoing, incoming ?? outgoing, 'Stage 4e rollback');
  const status = safeGitOutput(context, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (status.length > 0) {
    throw new Error('Stage 4e rollback requires a completely clean tracked and untracked worktree');
  }
}

export function assertExactRollbackCheckout(projectRoot: string, commit: string): void {
  const context = canonicalGitContext(projectRoot);
  const head = safeGitOutput(context, ['rev-parse', '--verify', 'HEAD']);
  if (head !== commit) throw new Error('Rollback code command did not select the exact Stage 4d commit');
  try {
    safeGitWrite(context, ['diff', '--quiet', '--']);
    safeGitWrite(context, ['diff', '--cached', '--quiet', '--']);
  } catch {
    throw new Error('Rollback checkout contains tracked changes after the code switch');
  }
  const untracked = safeGitOutput(context, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (untracked.length > 0) {
    throw new Error('Rollback checkout contains untracked build input after the code switch');
  }
}

export async function executeStage4eRollback(
  projectRoot: string,
  codeCommand: RollbackCommandVector,
  buildCommand: RollbackCommandVector,
  dependencies: Stage4eRollbackDependencies = {},
): Promise<Stage4eRollbackResult> {
  assertStage4eRollbackCommandShapes(codeCommand, buildCommand);
  const root = path.resolve(projectRoot);
  (dependencies.assertInvocationContext ?? assertInvocationContext)(root);
  (dependencies.assertCodeTarget ?? assertCodeTarget)(root, codeCommand[5]);
  (dependencies.assertCleanWorktree ?? assertCleanRollbackWorktree)(root, codeCommand[5]);
  const readInstallId =
    dependencies.readInstallId ?? ((cwd) => readRequiredInstallId(path.join(cwd, 'data', 'install-id')));
  const installId = readInstallId(root);
  const baseline = (dependencies.establishPrivateGroupBaseline ?? establishPrivateGroupBaseline)();
  const stopHost =
    dependencies.stopHost ??
    ((cwd: string) => {
      runFixedRollbackCommand(['bash', path.join(cwd, 'stop.sh')], cwd);
    });
  stopHost(root);
  (dependencies.waitForStopChildren ?? waitForStopChildren)(baseline);

  const acquireLease = dependencies.acquireLease ?? ((cwd: string) => acquireProtectedHostMaintenanceLease(cwd));
  const lease = acquireLease(root);
  let primaryError: unknown;
  try {
    lease.assertOwned();
    if (readInstallId(root) !== installId) throw new Error('Installation id changed before rollback manager removal');
    const neutralize = dependencies.neutralizeSupervisor ?? neutralizeStage4eSupervisorForRollback;
    const supervisor = neutralize({
      platform: dependencies.platform ?? currentPlatform(),
      projectRoot: root,
      nodePath: dependencies.nodePath ?? process.execPath,
      homeDir: dependencies.homeDir ?? os.homedir(),
      installId,
    });
    lease.assertOwned();

    const verify =
      dependencies.verifyZeroState ??
      (async (cwd: string, heldLease: HostMaintenanceLease) => {
        await verifyStage4eRollbackUnderLease(cwd, heldLease.identity);
      });
    await verify(root, lease);
    lease.assertOwned();

    const runCommand = dependencies.runCommand ?? runFixedRollbackCommand;
    runCommand(codeCommand, root);
    lease.assertOwned();
    if (readInstallId(root) !== installId) throw new Error('Installation id changed during the rollback code command');
    (dependencies.assertRollbackCheckout ?? assertExactRollbackCheckout)(root, codeCommand[5]);
    runCommand(buildCommand, root);
    lease.assertOwned();
    if (readInstallId(root) !== installId) throw new Error('Installation id changed during the rollback build command');
    (dependencies.assertRollbackCheckout ?? assertExactRollbackCheckout)(root, codeCommand[5]);
    await verify(root, lease);
    lease.assertOwned();
    if (readInstallId(root) !== installId) {
      throw new Error('Installation id changed during the final rollback stopped-state verification');
    }
    return { supervisor };
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      if (!lease.release()) {
        throw new Error(
          'Rollback maintenance lock was retained because ownership changed or a mutation writer remains',
        );
      }
    } catch (releaseError) {
      if (primaryError === undefined) throw releaseError;
      throw new AggregateError(
        [primaryError, releaseError],
        'Stage 4e rollback failed and its maintenance lock was not released',
      );
    }
  }
}
