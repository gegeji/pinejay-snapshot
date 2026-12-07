#!/usr/bin/env tsx
import { installDataDir } from '../src/shared/storage/install-paths.js';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runHostMaintenanceOperation } from '../src/shared/host-runtime/maintenance-command.js';
import { assertRunningUnderHostMaintenanceLease } from '../src/shared/host-runtime/maintenance-lock.js';
import { sameHostProcessIdentity, type HostProcessIdentity } from '../src/shared/host-runtime/process-identity.js';
import { trustedPnpmInvocation } from '../src/shared/host-runtime/trusted-package-manager.js';
import { MaintenanceFileTransaction, removeExactImport, setEnvValues } from './lib/maintenance-file-transaction.js';
import { createPackageMutationPlan, type PackageMutationPlan } from './lib/maintenance-package-plan.js';

export type ChannelStateOperation =
  'wechat-reauth' | 'whatsapp-auth' | 'whatsapp-own-number' | 'whatsapp-session-repair' | 'remove-wechat';

export interface ParsedArgs {
  projectRoot: string;
  dataDir: string;
  operation: ChannelStateOperation;
  worker: boolean;
  authArgs: string[];
}

export interface ChannelStateWriteAuthority {
  assertOwned(): void;
}

export type ChannelStateCommandRunner = (
  command: string,
  args: string[],
  cwd: string,
  authority: ChannelStateWriteAuthority,
) => void;

const WORKER_COMMAND = '__locked-channel-state-worker__';
const WHATSAPP_AUTH_METHODS = ['qr', 'pairing-code'] as const;

/**
 * Node's rename API accepts only path strings, so it cannot keep two parent
 * directories stable across a cross-directory archive. This tiny helper opens
 * both parents with O_NOFOLLOW, verifies their dev/inode generations, and uses
 * renameat through the pinned descriptors. Python is already a required host
 * dependency for the repository archival tool and exposes renameat directly.
 */
const PINNED_DIRECTORY_RENAME = String.raw`
import json
import os
import stat
import sys

source_parent, source_name, destination_parent, destination_name, expected_source, expected_destination, expected_kind = sys.argv[1:]
source_expected = json.loads(expected_source)
destination_expected = json.loads(expected_destination)
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
source_fd = os.open(source_parent, flags)
destination_fd = os.open(destination_parent, flags)
try:
    source_stat = os.fstat(source_fd)
    destination_stat = os.fstat(destination_fd)
    if (source_stat.st_dev, source_stat.st_ino) != (source_expected['device'], source_expected['inode']):
        raise RuntimeError('Pinned source parent identity changed')
    if (destination_stat.st_dev, destination_stat.st_ino) != (destination_expected['device'], destination_expected['inode']):
        raise RuntimeError('Pinned destination parent identity changed')
    source = os.stat(source_name, dir_fd=source_fd, follow_symlinks=False)
    if stat.S_ISLNK(source.st_mode):
        raise RuntimeError('Archive source is a symbolic link')
    if expected_kind == 'file' and not stat.S_ISREG(source.st_mode):
        raise RuntimeError('Archive source is not an ordinary file')
    if expected_kind == 'file' and source.st_nlink != 1:
        raise RuntimeError('Archive source is not an ordinary singleton file')
    if expected_kind == 'directory' and not stat.S_ISDIR(source.st_mode):
        raise RuntimeError('Archive source is not an ordinary directory')
    try:
        os.stat(destination_name, dir_fd=destination_fd, follow_symlinks=False)
        raise RuntimeError('Archive destination already exists')
    except FileNotFoundError:
        pass
    os.rename(source_name, destination_name, src_dir_fd=source_fd, dst_dir_fd=destination_fd)
    moved = os.stat(destination_name, dir_fd=destination_fd, follow_symlinks=False)
    if stat.S_ISLNK(moved.st_mode) or moved.st_dev != source.st_dev or moved.st_ino != source.st_ino:
        raise RuntimeError('Archive destination changed during pinned rename')
finally:
    os.close(destination_fd)
    os.close(source_fd)
`;

function requiredValue(argv: string[], flag: string): string {
  const index = argv.indexOf(flag);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value || value.startsWith('--')) throw new Error(`Missing ${flag}`);
  return value;
}

export function validateWhatsAppAuthArgs(argv: string[]): string[] {
  let method: (typeof WHATSAPP_AUTH_METHODS)[number] = 'qr';
  let phone: string | undefined;
  let methodSeen = false;
  let phoneSeen = false;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--method') {
      if (methodSeen) throw new Error('WhatsApp --method may be specified only once');
      methodSeen = true;
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error('Missing WhatsApp --method value');
      if (!(WHATSAPP_AUTH_METHODS as readonly string[]).includes(value)) {
        throw new Error(`Unsupported WhatsApp auth method: ${value} (expected qr or pairing-code)`);
      }
      method = value as (typeof WHATSAPP_AUTH_METHODS)[number];
      index += 1;
      continue;
    }
    if (flag === '--phone') {
      if (phoneSeen) throw new Error('WhatsApp --phone may be specified only once');
      phoneSeen = true;
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error('Missing WhatsApp --phone value');
      phone = value;
      index += 1;
      continue;
    }
    throw new Error(`Unsupported WhatsApp auth argument: ${flag ?? '<missing>'}`);
  }
  if (method === 'pairing-code') {
    if (!phone) throw new Error('--phone is required for pairing-code method');
    if (!/^\d{8,15}$/.test(phone)) {
      throw new Error('WhatsApp pairing phone must contain 8 to 15 digits with country code');
    }
    return ['--method', method, '--phone', phone];
  }
  if (phone !== undefined) throw new Error('--phone is only valid with pairing-code method');
  return ['--method', method];
}

export function parseChannelStateArgs(argv: string[]): ParsedArgs {
  const worker = argv[0] === WORKER_COMMAND;
  const effectiveArgv = worker ? argv.slice(1) : argv;
  const operation = requiredValue(effectiveArgv, '--operation') as ChannelStateOperation;
  if (
    !['wechat-reauth', 'whatsapp-auth', 'whatsapp-own-number', 'whatsapp-session-repair', 'remove-wechat'].includes(
      operation,
    )
  ) {
    throw new Error(`Unsupported channel-state operation: ${operation}`);
  }
  const separator = effectiveArgv.indexOf('--');
  const rawOperationArgs = separator >= 0 ? effectiveArgv.slice(separator + 1) : [];
  if (operation !== 'whatsapp-auth' && rawOperationArgs.length > 0) {
    throw new Error(`${operation} does not accept operation arguments`);
  }
  const projectRoot = path.resolve(requiredValue(effectiveArgv, '--project-root'));
  return {
    projectRoot,
    dataDir: installDataDir(projectRoot),
    operation,
    worker,
    authArgs: operation === 'whatsapp-auth' ? validateWhatsAppAuthArgs(rawOperationArgs) : [],
  };
}

export function acquireChannelStateWriteAuthority(projectRoot: string): ChannelStateWriteAuthority {
  const root = path.resolve(projectRoot);
  const pinned = assertRunningUnderHostMaintenanceLease(root);

  const assertOwned = (): void => {
    let current: HostProcessIdentity;
    try {
      current = assertRunningUnderHostMaintenanceLease(root);
    } catch (error) {
      throw new Error('Cannot verify protected maintenance authority before channel-state mutation', {
        cause: error,
      });
    }
    if (!sameHostProcessIdentity(current, pinned)) {
      throw new Error('Host maintenance lock ownership changed before channel-state mutation');
    }
  };
  assertOwned();
  return { assertOwned };
}

interface ManagedRoots {
  projectRoot: string;
  dataDir: string;
}

function withinRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return !(relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
}

function resolvedManagedPath(roots: ManagedRoots, target: string): { root: string; resolved: string } {
  const resolved = path.resolve(target);
  for (const root of [path.resolve(roots.projectRoot), path.resolve(roots.dataDir)]) {
    if (withinRoot(root, resolved)) return { root, resolved };
  }
  throw new Error(`Refusing state path outside the project and state roots: ${target}`);
}

function lstatOrNull(target: string): fs.Stats | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return stat;
}

function assertOrdinaryManagedRoot(root: string): string {
  const stat = lstatOrNull(root);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Managed root must be an ordinary directory: ${root}`);
  }
  return root;
}

function assertOrdinaryPath(roots: ManagedRoots, target: string, expected: 'file' | 'directory'): fs.Stats | null {
  const { root, resolved } = resolvedManagedPath(roots, target);
  assertOrdinaryManagedRoot(root);
  const relative = path.relative(root, resolved);
  const parts = relative === '' ? [] : relative.split(path.sep);
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    const ancestor = lstatOrNull(current);
    if (!ancestor) return null;
    if (ancestor.isSymbolicLink()) throw new Error(`Refusing symbolic-link state path ancestor: ${current}`);
    if (!ancestor.isDirectory()) throw new Error(`Refusing non-directory state path ancestor: ${current}`);
  }
  const stat = lstatOrNull(resolved);
  if (!stat) return null;
  if (stat.isSymbolicLink()) throw new Error(`Refusing symbolic-link state path: ${resolved}`);
  if (expected === 'file' ? !stat.isFile() : !stat.isDirectory()) {
    throw new Error(`Refusing non-${expected} state path: ${resolved}`);
  }
  if (expected === 'file' && stat.nlink !== 1) {
    throw new Error(`Refusing hard-linked state path: ${resolved}`);
  }
  return stat;
}

function chmodOrdinaryPath(roots: ManagedRoots, target: string, expected: 'file' | 'directory', mode: number): void {
  const stat = assertOrdinaryPath(roots, target, expected);
  if (!stat) throw new Error(`Required ${expected} is missing: ${target}`);
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (expected === 'file') {
      if (!opened.isFile() || opened.nlink !== 1) throw new Error(`Refusing unsafe state file: ${target}`);
    } else if (!opened.isDirectory()) {
      throw new Error(`Refusing unsafe state directory: ${target}`);
    }
    fs.fchmodSync(fd, mode);
  } finally {
    fs.closeSync(fd);
  }
}

function ensurePrivateDirectory(roots: ManagedRoots, target: string, authority: ChannelStateWriteAuthority): void {
  const { root, resolved } = resolvedManagedPath(roots, target);
  assertOrdinaryManagedRoot(root);
  const relative = path.relative(root, resolved);
  let current = root;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    authority.assertOwned();
    const stat = assertOrdinaryPath(roots, current, 'directory');
    if (!stat) {
      fs.mkdirSync(current, { mode: 0o700 });
      authority.assertOwned();
    }
    authority.assertOwned();
    assertOrdinaryPath(roots, current, 'directory');
    chmodOrdinaryPath(roots, current, 'directory', 0o700);
    authority.assertOwned();
  }
}

function securePrivateTree(roots: ManagedRoots, target: string, authority: ChannelStateWriteAuthority): void {
  const stat = assertOrdinaryPath(roots, target, 'directory');
  if (!stat) throw new Error(`Required private state directory is missing: ${target}`);
  authority.assertOwned();
  chmodOrdinaryPath(roots, target, 'directory', 0o700);
  authority.assertOwned();
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    const child = path.join(target, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Refusing symbolic-link state path: ${child}`);
    if (entry.isDirectory()) {
      securePrivateTree(roots, child, authority);
      continue;
    }
    if (!entry.isFile()) throw new Error(`Refusing non-file private state entry: ${child}`);
    assertOrdinaryPath(roots, child, 'file');
    authority.assertOwned();
    chmodOrdinaryPath(roots, child, 'file', 0o600);
    authority.assertOwned();
  }
  authority.assertOwned();
  const secured = assertOrdinaryPath(roots, target, 'directory');
  if (!secured || (secured.mode & 0o777) !== 0o700) {
    throw new Error(`Private state directory is not mode 0700: ${target}`);
  }
  authority.assertOwned();
}

function createPrivateBackupDirectory(
  roots: ManagedRoots,
  operation: string,
  authority: ChannelStateWriteAuthority,
): string {
  const root = path.join(roots.dataDir, 'channel-state-backups');
  const operationRoot = path.join(root, operation);
  ensurePrivateDirectory(roots, operationRoot, authority);
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
  const backup = path.join(operationRoot, `${stamp}-${process.pid}`);
  authority.assertOwned();
  assertOrdinaryPath(roots, operationRoot, 'directory');
  if (lstatOrNull(backup)) throw new Error(`Backup target already exists: ${backup}`);
  fs.mkdirSync(backup, { mode: 0o700 });
  authority.assertOwned();
  assertOrdinaryPath(roots, backup, 'directory');
  return backup;
}

interface DirectoryIdentity {
  device: number;
  inode: number;
}

function pinOrdinaryDirectory(roots: ManagedRoots, directory: string): DirectoryIdentity {
  const visible = assertOrdinaryPath(roots, directory, 'directory');
  if (!visible) throw new Error(`Required directory is missing: ${directory}`);
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    const checked = assertOrdinaryPath(roots, directory, 'directory');
    if (!opened.isDirectory() || !checked || opened.dev !== checked.dev || opened.ino !== checked.ino) {
      throw new Error(`State parent changed while it was being pinned: ${directory}`);
    }
    return { device: opened.dev, inode: opened.ino };
  } finally {
    fs.closeSync(fd);
  }
}

function moveExactPathWithPinnedParents(
  roots: ManagedRoots,
  source: string,
  destination: string,
  expected: 'file' | 'directory',
  authority: ChannelStateWriteAuthority,
): void {
  const sourceParent = path.dirname(source);
  const destinationParent = path.dirname(destination);
  const sourceDirectory = pinOrdinaryDirectory(roots, sourceParent);
  const destinationDirectory = pinOrdinaryDirectory(roots, destinationParent);
  authority.assertOwned();
  const result = spawnSync(
    'python3',
    [
      '-I',
      '-c',
      PINNED_DIRECTORY_RENAME,
      sourceParent,
      path.basename(source),
      destinationParent,
      path.basename(destination),
      JSON.stringify(sourceDirectory),
      JSON.stringify(destinationDirectory),
      expected,
    ],
    { cwd: roots.projectRoot, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Pinned channel-state rename failed: ${result.stderr.trim() || `exit ${result.status}`}`);
  }
  authority.assertOwned();
}

function archiveExactPath(
  roots: ManagedRoots,
  source: string,
  backup: string,
  expected: 'file' | 'directory',
  authority: ChannelStateWriteAuthority,
): boolean {
  authority.assertOwned();
  if (!assertOrdinaryPath(roots, source, expected)) return false;
  const destination = path.join(backup, path.basename(source));
  assertOrdinaryPath(roots, backup, 'directory');
  if (lstatOrNull(destination)) throw new Error(`Backup target already exists: ${destination}`);
  if (expected === 'directory') securePrivateTree(roots, source, authority);
  authority.assertOwned();
  chmodOrdinaryPath(roots, source, expected, expected === 'directory' ? 0o700 : 0o600);
  authority.assertOwned();
  assertOrdinaryPath(roots, source, expected);
  assertOrdinaryPath(roots, backup, 'directory');
  moveExactPathWithPinnedParents(roots, source, destination, expected, authority);
  authority.assertOwned();
  if (lstatOrNull(source)) throw new Error(`Archived state still exists at source: ${source}`);
  assertOrdinaryPath(roots, destination, expected);
  return true;
}

function restoreArchivedExactPath(
  roots: ManagedRoots,
  source: string,
  destination: string,
  expected: 'file' | 'directory',
  authority: ChannelStateWriteAuthority,
): void {
  authority.assertOwned();
  if (!assertOrdinaryPath(roots, source, expected)) {
    throw new Error(`Archived state is missing during rollback: ${source}`);
  }
  assertOrdinaryPath(roots, path.dirname(destination), 'directory');
  if (lstatOrNull(destination)) throw new Error(`Rollback target already exists: ${destination}`);
  moveExactPathWithPinnedParents(roots, source, destination, expected, authority);
  if (lstatOrNull(source)) throw new Error(`Archived state still exists after rollback: ${source}`);
  if (!assertOrdinaryPath(roots, destination, expected)) {
    throw new Error(`Restored state is missing after rollback: ${destination}`);
  }
}

function restoreArchivedDirectoryWithoutOverwrite(
  roots: ManagedRoots,
  source: string,
  destination: string,
  authority: ChannelStateWriteAuthority,
): void {
  authority.assertOwned();
  securePrivateTree(roots, source, authority);
  assertOrdinaryPath(roots, path.dirname(destination), 'directory');
  if (lstatOrNull(destination)) throw new Error(`Restore target already exists: ${destination}`);
  fs.mkdirSync(destination, { mode: 0o700 });
  authority.assertOwned();
  assertOrdinaryPath(roots, destination, 'directory');

  const copyDirectory = (from: string, to: string): void => {
    const expectedNames = fs
      .readdirSync(from, { withFileTypes: true })
      .map((entry) => entry.name)
      .sort();
    for (const name of expectedNames) {
      const fromChild = path.join(from, name);
      const toChild = path.join(to, name);
      authority.assertOwned();
      const sourceStat = lstatOrNull(fromChild);
      if (!sourceStat || sourceStat.isSymbolicLink()) {
        throw new Error(`Archived state changed during restore: ${fromChild}`);
      }
      if (sourceStat.isDirectory()) {
        if (lstatOrNull(toChild)) throw new Error(`Restore target already exists: ${toChild}`);
        fs.mkdirSync(toChild, { mode: 0o700 });
        copyDirectory(fromChild, toChild);
        continue;
      }
      if (!sourceStat.isFile() || sourceStat.nlink !== 1) {
        throw new Error(`Refusing unsafe archived state entry: ${fromChild}`);
      }
      const sourceFd = fs.openSync(fromChild, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const openedSource = fs.fstatSync(sourceFd);
        if (!openedSource.isFile() || openedSource.nlink !== 1) {
          throw new Error(`Refusing unsafe archived state file: ${fromChild}`);
        }
        const destinationFd = fs.openSync(
          toChild,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
          0o600,
        );
        try {
          const openedDestination = fs.fstatSync(destinationFd);
          if (!openedDestination.isFile() || openedDestination.nlink !== 1) {
            throw new Error(`Refusing unsafe restored state file: ${toChild}`);
          }
          fs.fchmodSync(destinationFd, 0o600);
          fs.writeFileSync(destinationFd, fs.readFileSync(sourceFd));
          fs.fsyncSync(destinationFd);
        } finally {
          fs.closeSync(destinationFd);
        }
      } finally {
        fs.closeSync(sourceFd);
      }
    }
    authority.assertOwned();
    const restoredNames = fs.readdirSync(to).sort();
    if (JSON.stringify(restoredNames) !== JSON.stringify(expectedNames)) {
      throw new Error(`Restore target changed while archived state was copied: ${to}`);
    }
    chmodOrdinaryPath(roots, to, 'directory', 0o700);
    authority.assertOwned();
  };

  copyDirectory(source, destination);
}

function preserveFailedWhatsAppAuthAndRestoreOriginal(
  roots: ManagedRoots,
  auth: string,
  backup: string | null,
  authority: ChannelStateWriteAuthority,
): string | null {
  const archivedOriginal = backup ? path.join(backup, path.basename(auth)) : null;
  const hasArchivedOriginal =
    archivedOriginal !== null && assertOrdinaryPath(roots, archivedOriginal, 'directory') !== null;
  const hasFailedAttempt = assertOrdinaryPath(roots, auth, 'directory') !== null;
  if (!hasArchivedOriginal && !hasFailedAttempt) return backup;

  const recoveryBackup = backup ?? createPrivateBackupDirectory(roots, 'whatsapp-auth', authority);
  if (hasFailedAttempt) {
    const failedAttemptRoot = path.join(recoveryBackup, 'failed-attempt');
    ensurePrivateDirectory(roots, failedAttemptRoot, authority);
    archiveExactPath(roots, auth, failedAttemptRoot, 'directory', authority);
  }
  if (hasArchivedOriginal) {
    restoreArchivedDirectoryWithoutOverwrite(roots, archivedOriginal!, auth, authority);
  }
  return recoveryBackup;
}

function readOrdinarySingletonFile(roots: ManagedRoots, target: string, authority: ChannelStateWriteAuthority): string {
  authority.assertOwned();
  const pathStat = assertOrdinaryPath(roots, target, 'file');
  if (!pathStat) return '';
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1) throw new Error(`Refusing unsafe state file: ${target}`);
    const contents = fs.readFileSync(fd, 'utf8');
    authority.assertOwned();
    const visible = assertOrdinaryPath(roots, target, 'file');
    if (!visible || visible.dev !== opened.dev || visible.ino !== opened.ino) {
      throw new Error(`State file changed while it was being read: ${target}`);
    }
    return contents;
  } finally {
    fs.closeSync(fd);
  }
}

function runChecked(command: string, args: string[], cwd: string, authority: ChannelStateWriteAuthority): void {
  authority.assertOwned();
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', env: process.env });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed with exit ${String(result.status)}`);
  }
  authority.assertOwned();
}

function verifyRegisteredWhatsAppCredentials(roots: ManagedRoots, authority: ChannelStateWriteAuthority): void {
  const credentialsPath = path.join(roots.projectRoot, 'store', 'auth', 'creds.json');
  authority.assertOwned();
  const stat = assertOrdinaryPath(roots, credentialsPath, 'file');
  if (!stat) throw new Error('WhatsApp authentication worker exited without credentials');
  const fd = fs.openSync(credentialsPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let parsed: unknown;
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1) {
      throw new Error('WhatsApp credentials are not an ordinary singleton file');
    }
    parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally {
    fs.closeSync(fd);
  }
  const candidate = parsed as { registered?: unknown; me?: { id?: unknown } };
  if (
    candidate.registered !== true ||
    typeof candidate.me?.id !== 'string' ||
    !/^[^\s@]+(?::[^\s@]+)?@s\.whatsapp\.net$/.test(candidate.me.id)
  ) {
    throw new Error('WhatsApp authentication worker exited without durable registered credentials');
  }
  authority.assertOwned();
}

export function performPrivateChannelStateOperation(
  args: ParsedArgs,
  authority: ChannelStateWriteAuthority,
  runCommand: ChannelStateCommandRunner = runChecked,
): string | null {
  const { projectRoot, operation } = args;
  const roots: ManagedRoots = { projectRoot, dataDir: args.dataDir };
  const runPnpm = (pnpmArgs: string[]): void => {
    const invocation = trustedPnpmInvocation(pnpmArgs);
    runCommand(invocation.command, invocation.args, projectRoot, authority);
  };
  authority.assertOwned();
  if (operation === 'wechat-reauth') {
    const auth = path.join(roots.dataDir, 'wechat', 'auth.json');
    let backup: string | null = null;
    if (assertOrdinaryPath(roots, auth, 'file')) {
      backup = createPrivateBackupDirectory(roots, operation, authority);
      archiveExactPath(roots, auth, backup, 'file', authority);
    }
    ensurePrivateDirectory(roots, path.dirname(auth), authority);
    runCommand(process.execPath, ['--import', 'tsx', 'setup/wechat-auth.ts'], projectRoot, authority);
    const saved = JSON.parse(readOrdinarySingletonFile(roots, auth, authority));
    if (!saved.botToken || !saved.accountId) {
      throw new Error('WeChat authentication worker exited without durable credentials');
    }
    return backup;
  }

  if (operation === 'whatsapp-auth') {
    const auth = path.join(projectRoot, 'store', 'auth');
    let backup: string | null = null;
    try {
      if (assertOrdinaryPath(roots, auth, 'directory')) {
        backup = createPrivateBackupDirectory(roots, operation, authority);
        archiveExactPath(roots, auth, backup, 'directory', authority);
      }
      ensurePrivateDirectory(roots, auth, authority);
      runPnpm(['exec', 'tsx', 'setup/whatsapp-auth.ts', ...args.authArgs]);
      securePrivateTree(roots, auth, authority);
      verifyRegisteredWhatsAppCredentials(roots, authority);
      return backup;
    } catch (error) {
      try {
        preserveFailedWhatsAppAuthAndRestoreOriginal(roots, auth, backup, authority);
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          'WhatsApp authentication failed and its previous state could not be restored safely',
        );
      }
      throw error;
    }
  }

  if (operation === 'whatsapp-own-number') {
    const transaction = new MaintenanceFileTransaction(projectRoot, operation, ['.env'], new Date(), () =>
      authority.assertOwned(),
    );
    const envPath = path.join(projectRoot, '.env');
    const source = readOrdinarySingletonFile(roots, envPath, authority);
    transaction.write('.env', setEnvValues(source, { ASSISTANT_HAS_OWN_NUMBER: 'true' }), 0o600);
    transaction.complete();
    return transaction.backupRoot;
  }

  if (operation === 'whatsapp-session-repair') {
    const auth = path.join(projectRoot, 'store', 'auth');
    if (!assertOrdinaryPath(roots, auth, 'directory')) return null;
    const sessions = fs
      .readdirSync(auth)
      .filter((name) => /^session-[^/]+\.json$/.test(name))
      .sort();
    if (sessions.length === 0) return null;
    const backup = createPrivateBackupDirectory(roots, operation, authority);
    const archived: string[] = [];
    try {
      for (const name of sessions) {
        if (archiveExactPath(roots, path.join(auth, name), backup, 'file', authority)) archived.push(name);
      }
    } catch (error) {
      const rollbackErrors: unknown[] = [];
      for (const name of archived.reverse()) {
        try {
          restoreArchivedExactPath(roots, path.join(backup, name), path.join(auth, name), 'file', authority);
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (rollbackErrors.length > 0) {
        throw new AggregateError(
          [error, ...rollbackErrors],
          'WhatsApp session repair failed and its archived sessions could not be restored safely',
        );
      }
      throw error;
    }
    return backup;
  }

  const initialPackageJson = JSON.parse(
    readOrdinarySingletonFile(roots, path.join(projectRoot, 'package.json'), authority),
  ) as { dependencies?: Record<string, string> };
  const packagePlan: PackageMutationPlan | null = initialPackageJson.dependencies?.['wechat-ilink-client']
    ? createPackageMutationPlan(projectRoot, { remove: ['wechat-ilink-client'] }, (command, commandArgs, cwd) =>
        runCommand(command, commandArgs, cwd, authority),
      )
    : null;
  const backup = createPrivateBackupDirectory(roots, operation, authority);
  const transaction = new MaintenanceFileTransaction(
    projectRoot,
    operation,
    ['.env', 'package.json', 'pnpm-lock.yaml', 'src/core/channels/index.ts'],
    new Date(),
    () => authority.assertOwned(),
  );
  const wechatState = path.join(roots.dataDir, 'wechat');
  const wechatSource = path.join(projectRoot, 'src', 'shared', 'channels', 'wechat.ts');
  const indexRelative = 'src/core/channels/index.ts';
  const envRelative = '.env';
  const packageRelative = 'package.json';
  const lockRelative = 'pnpm-lock.yaml';
  let stateArchived = false;
  let sourceArchived = false;
  try {
    stateArchived = archiveExactPath(roots, wechatState, backup, 'directory', authority);
    sourceArchived = archiveExactPath(roots, wechatSource, backup, 'file', authority);

    const indexSource = readOrdinarySingletonFile(roots, path.join(projectRoot, indexRelative), authority);
    transaction.write(indexRelative, removeExactImport(indexSource, './wechat.js'));
    const envSource = readOrdinarySingletonFile(roots, path.join(projectRoot, envRelative), authority);
    if (envSource !== '') transaction.write(envRelative, setEnvValues(envSource, { WECHAT_ENABLED: null }), 0o600);

    if (packagePlan) {
      transaction.write(packageRelative, packagePlan.packageJson);
      transaction.write(lockRelative, packagePlan.lockfile);
      runPnpm(['install', '--frozen-lockfile']);
      transaction.verify(packageRelative);
      transaction.verify(lockRelative);
    }
    runPnpm(['run', 'build']);
    transaction.complete();
    return backup;
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    try {
      transaction.restore();
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
    try {
      if (sourceArchived) {
        restoreArchivedExactPath(
          roots,
          path.join(backup, path.basename(wechatSource)),
          wechatSource,
          'file',
          authority,
        );
      }
      if (stateArchived) {
        restoreArchivedExactPath(
          roots,
          path.join(backup, path.basename(wechatState)),
          wechatState,
          'directory',
          authority,
        );
      }
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
    try {
      if (packagePlan) {
        runPnpm(['install', '--frozen-lockfile']);
        transaction.verify(packageRelative);
        transaction.verify(lockRelative);
      }
      runPnpm(['run', 'build']);
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
    if (rollbackErrors.length > 0) {
      throw new AggregateError(
        [error, ...rollbackErrors],
        'WeChat removal failed and rollback could not restore all state',
      );
    }
    throw error;
  }
}

async function main(): Promise<void> {
  const args = parseChannelStateArgs(process.argv.slice(2));
  if (args.worker) {
    const previousUmask = process.umask(0o077);
    try {
      const authority = acquireChannelStateWriteAuthority(args.projectRoot);
      const backup = performPrivateChannelStateOperation(args, authority);
      process.stdout.write(
        backup ? `Archived replaced state at ${backup}\n` : 'No matching state required archival.\n',
      );
    } finally {
      process.umask(previousUmask);
    }
    return;
  }

  execFileSync('bash', [path.join(args.projectRoot, 'stop.sh')], {
    cwd: args.projectRoot,
    stdio: 'inherit',
  });
  if (args.operation === 'whatsapp-auth') {
    const method = args.authArgs[1];
    if (method === 'pairing-code') {
      runHostMaintenanceOperation(args.projectRoot, {
        kind: 'channel-state',
        operation: args.operation,
        method,
        phone: args.authArgs[3]!,
      });
    } else {
      runHostMaintenanceOperation(args.projectRoot, {
        kind: 'channel-state',
        operation: args.operation,
        method: 'qr',
      });
    }
  } else {
    runHostMaintenanceOperation(args.projectRoot, { kind: 'channel-state', operation: args.operation });
  }

  if (args.operation === 'remove-wechat') {
    const deploy = trustedPnpmInvocation(['workflow', 'deploy']);
    execFileSync(deploy.command, deploy.args, { cwd: args.projectRoot, stdio: 'inherit' });
  } else {
    execFileSync('bash', [path.join(args.projectRoot, 'start.sh')], {
      cwd: args.projectRoot,
      stdio: 'inherit',
    });
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  });
}
