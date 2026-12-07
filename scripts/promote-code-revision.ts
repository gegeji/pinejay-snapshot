#!/usr/bin/env tsx
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  runHostMaintenanceOperation,
  sanitizedMaintenanceEnvironment,
} from '../src/shared/host-runtime/maintenance-command.js';
import {
  assertCanonicalGitContext as assertGitContext,
  assertNoExternalCheckoutFilters,
  canonicalGitContext,
  type CanonicalGitContext,
  safeGitOutput as gitOutput,
  safeGitWrite as gitWrite,
  safeGitWriteInput as gitWriteInput,
} from '../src/shared/host-runtime/git-checkout-safety.js';
import { assertRunningUnderHostMaintenanceLease } from '../src/shared/host-runtime/maintenance-lock.js';
import { trustedPnpmInvocation } from '../src/shared/host-runtime/trusted-package-manager.js';

export interface PromotionRequest {
  projectRoot: string;
  requestedRevision: string;
  expectedBranch: 'main';
  expectedHead: string;
  expectedRevision: string;
  now?: Date;
}

export interface PromotionResult {
  revision: string;
  backup: string;
}

export interface PromotionDependencies {
  assertLease?: (projectRoot: string) => void;
  afterBackupCreated?: () => void;
  beforeTreeUpdate?: () => void;
}

function requiredValue(argv: string[], flag: string): string {
  const index = argv.indexOf(flag);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value || value.startsWith('--')) throw new Error(`Missing ${flag}`);
  return value;
}

function assertFullCommit(value: string, description: string): void {
  if (!/^[0-9a-f]{40}$/.test(value)) throw new Error(`${description} is not a full commit id`);
}

function assertClean(context: CanonicalGitContext): void {
  if (gitOutput(context, ['status', '--porcelain=v1', '--untracked-files=all']) !== '') {
    throw new Error('Code promotion requires a clean canonical working tree and index');
  }
}

function assertExplicitTreeState(context: CanonicalGitContext, revision: string): void {
  const expectedTree = gitOutput(context, ['rev-parse', '--verify', `${revision}^{tree}`]);
  const indexTree = gitOutput(context, ['write-tree']);
  if (indexTree !== expectedTree) {
    throw new Error('Code promotion requires a clean canonical working tree and index');
  }
  try {
    gitWrite(context, ['diff-files', '--quiet', '--']);
  } catch {
    throw new Error('Code promotion requires a clean canonical working tree and index');
  }
  if (gitOutput(context, ['ls-files', '--others', '--exclude-standard', '-z']) !== '') {
    throw new Error('Code promotion requires a clean canonical working tree and index');
  }
}

function acquireRepositoryLock(lockPath: string, description: string): () => void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let fd: number;
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
  } catch (error) {
    throw new Error(`Cannot acquire ${description}; another Git operation is active`, { cause: error });
  }
  fs.closeSync(fd);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    fs.unlinkSync(lockPath);
  };
}

function updatePromotionRefs(
  context: CanonicalGitContext,
  backupRef: string,
  outgoing: string,
  incoming: string,
): void {
  gitWriteInput(
    context,
    ['update-ref', '--stdin'],
    [
      'start',
      `create ${backupRef} ${outgoing}`,
      `update refs/heads/main ${incoming} ${outgoing}`,
      'prepare',
      'commit',
      '',
    ].join('\n'),
  );
}

function assertPromotionExpectations(context: CanonicalGitContext, request: PromotionRequest): string {
  assertGitContext(context);
  const branch = gitOutput(context, ['symbolic-ref', '--short', 'HEAD']);
  if (branch !== request.expectedBranch) {
    throw new Error(`Canonical branch changed during stop: expected ${request.expectedBranch}, got ${branch}`);
  }
  const head = gitOutput(context, ['rev-parse', '--verify', 'HEAD^{commit}']);
  assertFullCommit(head, 'Current HEAD');
  if (head !== request.expectedHead) {
    throw new Error(`Canonical HEAD changed during stop: expected ${request.expectedHead}, got ${head}`);
  }
  const revision = gitOutput(context, ['rev-parse', '--verify', `${request.requestedRevision}^{commit}`]);
  assertFullCommit(revision, 'Resolved revision');
  if (revision !== request.expectedRevision) {
    throw new Error(`Promotion target changed during stop: expected ${request.expectedRevision}, got ${revision}`);
  }
  assertClean(context);
  return revision;
}

export function performLockedPromotion(
  request: PromotionRequest,
  dependencies: PromotionDependencies = {},
): PromotionResult {
  const context = canonicalGitContext(request.projectRoot);
  const projectRoot = context.projectRoot;
  const assertLease = dependencies.assertLease ?? assertRunningUnderHostMaintenanceLease;
  assertLease(projectRoot);
  const head = request.expectedHead;
  assertNoExternalCheckoutFilters(context, head, request.expectedRevision);
  const revision = assertPromotionExpectations(context, request);

  const stamp = (request.now ?? new Date())
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
  const backup = `backup/pre-promotion-${head.slice(0, 12)}-${stamp}`;
  const backupRef = `refs/heads/${backup}`;
  const existingRefs = gitOutput(context, ['for-each-ref', '--format=%(refname)', backupRef]);
  if (existingRefs !== '') throw new Error(`Backup ref already exists: ${backup}`);

  let releaseHeadLock: (() => void) | undefined;
  let releaseMainLock: (() => void) | undefined;
  let releaseBackupLock: (() => void) | undefined;
  let refsCommitted = false;
  let treeUpdated = false;
  let completed = false;
  let primaryError: unknown;
  try {
    // Git owns all ref lock files while committing the backup and main update
    // in one reference transaction. A pre-created HEAD.lock would conflict
    // with update-ref because main is the checked-out symbolic HEAD.
    assertLease(projectRoot);
    assertNoExternalCheckoutFilters(context, head, revision);
    assertPromotionExpectations(context, request);
    updatePromotionRefs(context, backupRef, head, revision);
    refsCommitted = true;

    releaseHeadLock = acquireRepositoryLock(path.join(context.gitDir, 'HEAD.lock'), 'canonical HEAD guard');
    releaseMainLock = acquireRepositoryLock(
      path.join(context.gitDir, 'refs', 'heads', 'main.lock'),
      'canonical main ref guard',
    );
    releaseBackupLock = acquireRepositoryLock(
      path.join(context.gitDir, `${backupRef}.lock`),
      'promotion backup ref guard',
    );
    if (gitOutput(context, ['symbolic-ref', '--short', 'HEAD']) !== request.expectedBranch) {
      throw new Error('Canonical branch changed before the promotion tree update');
    }
    if (gitOutput(context, ['rev-parse', '--verify', 'refs/heads/main^{commit}']) !== revision) {
      throw new Error('Canonical main ref changed after the promotion ref transaction');
    }
    if (gitOutput(context, ['rev-parse', '--verify', `${backupRef}^{commit}`]) !== head) {
      throw new Error('Promotion backup ref changed after the promotion ref transaction');
    }

    dependencies.afterBackupCreated?.();
    dependencies.beforeTreeUpdate?.();
    assertLease(projectRoot);
    assertExplicitTreeState(context, head);

    gitWrite(context, ['read-tree', '-m', '-u', head, revision]);
    treeUpdated = true;
    assertExplicitTreeState(context, revision);
    assertLease(projectRoot);
    completed = true;
  } catch (error) {
    primaryError = error;
  } finally {
    if (!completed && refsCommitted) {
      const recoveryErrors: unknown[] = [];
      if (treeUpdated) {
        try {
          gitWrite(context, ['read-tree', '-m', '-u', revision, head]);
        } catch (error) {
          recoveryErrors.push(error);
        }
      }
      try {
        // update-ref also locks HEAD when main is checked out, so release both
        // guards before the compare-and-swap rollback. The explicit main ref
        // keeps rollback independent of the currently selected branch.
        releaseMainLock?.();
        releaseMainLock = undefined;
        releaseHeadLock?.();
        releaseHeadLock = undefined;
        gitWrite(context, ['update-ref', 'refs/heads/main', head, revision]);
      } catch (error) {
        recoveryErrors.push(error);
      }
      if (recoveryErrors.length > 0) {
        primaryError = new AggregateError(
          [primaryError, ...recoveryErrors],
          'Code promotion failed and canonical main could not be restored safely',
        );
      }
    }
    releaseBackupLock?.();
    releaseMainLock?.();
    releaseHeadLock?.();
  }
  if (primaryError !== undefined) throw primaryError;

  assertGitContext(context);
  if (gitOutput(context, ['symbolic-ref', '--short', 'HEAD']) !== request.expectedBranch) {
    throw new Error('Promotion changed the canonical branch unexpectedly');
  }
  if (gitOutput(context, ['rev-parse', '--verify', 'HEAD^{commit}']) !== revision) {
    throw new Error('Promotion did not reach the resolved target revision');
  }
  assertClean(context);
  assertLease(projectRoot);

  process.stderr.write(`Promoted ${revision}; rollback ref: ${backup}\n`);
  return { revision, backup };
}

function parsePrivateRequest(argv: string[]): PromotionRequest {
  const expectedBranch = requiredValue(argv, '--expected-branch');
  if (expectedBranch !== 'main') throw new Error(`Unsupported expected branch: ${expectedBranch}`);
  const expectedHead = requiredValue(argv, '--expected-head');
  const expectedRevision = requiredValue(argv, '--expected-revision');
  assertFullCommit(expectedHead, 'Expected HEAD');
  assertFullCommit(expectedRevision, 'Expected revision');
  return {
    projectRoot: fs.realpathSync(path.resolve(requiredValue(argv, '--project-root'))),
    requestedRevision: requiredValue(argv, '--revision'),
    expectedBranch,
    expectedHead,
    expectedRevision,
  };
}

export function runPromotion(argv: string[]): void {
  if (argv.includes('--private-worker')) {
    const request = parsePrivateRequest(argv);
    assertRunningUnderHostMaintenanceLease(request.projectRoot);
    performLockedPromotion(request);
    return;
  }

  const projectRoot = fs.realpathSync(path.resolve(requiredValue(argv, '--project-root')));
  const requestedRevision = requiredValue(argv, '--revision');
  const context = canonicalGitContext(projectRoot);
  const expectedBranch = gitOutput(context, ['symbolic-ref', '--short', 'HEAD']);
  if (expectedBranch !== 'main') {
    throw new Error('Code promotion is allowed only from the canonical main branch');
  }
  const expectedHead = gitOutput(context, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const expectedRevision = gitOutput(context, ['rev-parse', '--verify', `${requestedRevision}^{commit}`]);
  assertFullCommit(expectedHead, 'Initial HEAD');
  assertFullCommit(expectedRevision, 'Resolved revision');
  assertNoExternalCheckoutFilters(context, expectedHead, expectedRevision);
  assertClean(context);

  execFileSync('bash', [path.join(projectRoot, 'stop.sh')], {
    cwd: projectRoot,
    stdio: 'inherit',
    env: sanitizedMaintenanceEnvironment(),
  });
  runHostMaintenanceOperation(projectRoot, {
    kind: 'promotion',
    revision: requestedRevision,
    expectedBranch,
    expectedHead,
    expectedRevision,
  });

  const deploy = trustedPnpmInvocation(['workflow', 'deploy']);
  execFileSync(deploy.command, deploy.args, {
    cwd: projectRoot,
    stdio: 'inherit',
    env: sanitizedMaintenanceEnvironment(),
  });
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    runPromotion(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
