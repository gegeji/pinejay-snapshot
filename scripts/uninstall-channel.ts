#!/usr/bin/env tsx
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runHostMaintenanceOperation } from '../src/shared/host-runtime/maintenance-command.js';
import { assertRunningUnderHostMaintenanceLease } from '../src/shared/host-runtime/maintenance-lock.js';
import { runTrustedPnpm } from '../src/shared/host-runtime/trusted-package-manager.js';
import { CHANNEL_INSTALL_MANIFEST, type ManifestFileUninstallChannel } from '../setup/channel-install-manifest.js';
import { envFileContainsAnyKey, MaintenanceFileTransaction, setEnvValues } from './lib/maintenance-file-transaction.js';
import { createPackageMutationPlan } from './lib/maintenance-package-plan.js';

export type RemovableChannel = ManifestFileUninstallChannel;
export type CommandRunner = (command: string, args: string[], cwd: string) => void;

function requiredValue(argv: string[], flag: string): string {
  const index = argv.indexOf(flag);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value || value.startsWith('--')) throw new Error(`Missing ${flag}`);
  return value;
}

function assertChannelUninstallArgv(argv: string[]): void {
  const valueFlags = new Set(['--project-root', '--channel']);
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === '--private-worker') {
      if (seen.has(argument)) throw new Error(`Duplicate argument: ${argument}`);
      seen.add(argument);
      continue;
    }
    if (!valueFlags.has(argument)) throw new Error(`Unsupported channel-uninstall argument: ${argument}`);
    if (seen.has(argument)) throw new Error(`Duplicate argument: ${argument}`);
    seen.add(argument);
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`Missing ${argument}`);
    index += 1;
  }
}

function parseChannel(value: string): RemovableChannel {
  if (!Object.hasOwn(CHANNEL_INSTALL_MANIFEST, value)) throw new Error(`Unsupported channel uninstall: ${value}`);
  if (value === 'wechat') {
    throw new Error('WeChat uninstall must use channel-state-maintenance so private state participates in rollback');
  }
  return value as RemovableChannel;
}

function removeExactInstalledText(source: string, exactText: string, file: string): string {
  const first = source.indexOf(exactText);
  if (first < 0) throw new Error(`Installed registration is missing or changed: ${file}`);
  if (source.indexOf(exactText, first + exactText.length) >= 0) {
    throw new Error(`Installed registration appears more than once: ${file}`);
  }
  return `${source.slice(0, first)}${source.slice(first + exactText.length)}`;
}

function exactOccurrenceCount(source: string, exactText: string): number {
  let count = 0;
  let offset = 0;
  while (true) {
    const index = source.indexOf(exactText, offset);
    if (index < 0) return count;
    count += 1;
    offset = index + exactText.length;
  }
}

function envContainsAnyKey(projectRoot: string, keys: readonly string[]): boolean {
  const envPath = path.join(projectRoot, '.env');
  if (!fs.existsSync(envPath)) return false;
  return envFileContainsAnyKey(fs.readFileSync(envPath, 'utf8'), keys);
}

function dependencyVersion(projectRoot: string, packageName: string): string | null {
  const parsed = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };
  return (
    parsed.dependencies?.[packageName] ??
    parsed.devDependencies?.[packageName] ??
    parsed.optionalDependencies?.[packageName] ??
    null
  );
}

function installedNodeModuleVersion(projectRoot: string, packageName: string): string | null {
  try {
    const packageJson = fs.realpathSync(path.join(projectRoot, 'node_modules', packageName, 'package.json'));
    const relative = path.relative(projectRoot, packageJson);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`Installed channel package escapes the project root: ${packageName}`);
    }
    const fd = fs.openSync(packageJson, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) {
        throw new Error(`Installed channel package is not an ordinary singleton file: ${packageName}`);
      }
      const parsed = JSON.parse(fs.readFileSync(fd, 'utf8')) as { version?: unknown };
      return typeof parsed.version === 'string' ? parsed.version : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function classifyChannelState(projectRoot: string, channel: RemovableChannel): 'installed' | 'uninstalled' {
  const config = CHANNEL_INSTALL_MANIFEST[channel];
  const requiredLocalFiles = 'requiredLocalFiles' in config ? config.requiredLocalFiles : [];
  for (const requiredLocalFile of requiredLocalFiles) {
    const target = path.join(projectRoot, requiredLocalFile);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`Required trunk-owned channel file is missing: ${requiredLocalFile}`);
      }
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
      throw new Error(`Required trunk-owned channel file is not an ordinary singleton file: ${requiredLocalFile}`);
    }
  }
  const sourcePresence = config.sourceFiles.map((sourceFile) => {
    const target = path.join(projectRoot, sourceFile);
    try {
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(`Channel source is not an ordinary file: ${sourceFile}`);
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  });
  const registrationCounts = config.registrations.map((registration) => {
    const target = path.join(projectRoot, registration.file);
    try {
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(`Channel registration target is not an ordinary file: ${registration.file}`);
      }
      return exactOccurrenceCount(fs.readFileSync(target, 'utf8'), registration.exactText);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw error;
    }
  });
  const declaredVersion = dependencyVersion(projectRoot, config.packageName);
  const moduleVersion = installedNodeModuleVersion(projectRoot, config.packageName);
  const envPresent = envContainsAnyKey(projectRoot, config.envKeys);
  if (
    sourcePresence.every(Boolean) &&
    registrationCounts.every((count) => count === 1) &&
    declaredVersion === config.packageVersion &&
    moduleVersion === config.packageVersion
  ) {
    return 'installed';
  }
  if (
    sourcePresence.every((present) => !present) &&
    registrationCounts.every((count) => count === 0) &&
    declaredVersion === null &&
    moduleVersion === null &&
    !envPresent
  ) {
    return 'uninstalled';
  }
  throw new Error(`Channel ${channel} is partially installed or its managed registration drifted; refusing mutation`);
}

function runChecked(command: string, args: string[], cwd: string): void {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', env: process.env });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed with exit ${String(result.status)}`);
  }
}

export function performProtectedChannelUninstall(
  projectRootInput: string,
  channel: RemovableChannel,
  run: CommandRunner = runChecked,
  now = new Date(),
  assertLease: (projectRoot: string) => void = assertRunningUnderHostMaintenanceLease,
): string {
  const projectRoot = fs.realpathSync(path.resolve(projectRootInput));
  const guarded = <T>(action: () => T): T => {
    assertLease(projectRoot);
    try {
      return action();
    } finally {
      assertLease(projectRoot);
    }
  };
  const config = CHANNEL_INSTALL_MANIFEST[channel];
  const initialState = guarded(() => classifyChannelState(projectRoot, channel));
  if (initialState === 'uninstalled') {
    process.stderr.write(`Channel ${channel} is already fully uninstalled\n`);
    return 'already-uninstalled';
  }
  const packagePlan = dependencyVersion(projectRoot, config.packageName)
    ? guarded(() =>
        createPackageMutationPlan(projectRoot, { remove: [config.packageName] }, (command, args, cwd) =>
          run(command, args, cwd),
        ),
      )
    : null;
  if (guarded(() => classifyChannelState(projectRoot, channel)) !== 'installed') {
    throw new Error(`Channel ${channel} changed while its uninstall was being planned`);
  }
  const trackedFiles = [
    ...config.sourceFiles,
    ...config.registrations.map((registration) => registration.file),
    '.env',
    'package.json',
    'pnpm-lock.yaml',
  ];
  const transaction = guarded(
    () =>
      new MaintenanceFileTransaction(projectRoot, `uninstall-channel-${channel}`, trackedFiles, now, () =>
        assertLease(projectRoot),
      ),
  );
  const write = (target: string, contents: string | Buffer, mode?: number): void => {
    guarded(() => transaction.write(target, contents, mode));
  };
  const remove = (target: string): void => guarded(() => transaction.remove(target));
  const runCommand = (command: string, args: string[]): void => guarded(() => run(command, args, projectRoot));
  const runPnpm = (args: string[]): void => guarded(() => runTrustedPnpm(run, args, projectRoot));

  try {
    if (guarded(() => classifyChannelState(projectRoot, channel)) !== 'installed') {
      throw new Error(`Channel ${channel} changed after its uninstall snapshot`);
    }
    for (const sourceFile of config.sourceFiles) remove(sourceFile);
    for (const registration of config.registrations) {
      const source = fs.readFileSync(path.join(projectRoot, registration.file), 'utf8');
      write(registration.file, removeExactInstalledText(source, registration.exactText, registration.file));
    }

    const envPath = path.join(projectRoot, '.env');
    const envSource = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
    write('.env', setEnvValues(envSource, Object.fromEntries(config.envKeys.map((key) => [key, null]))), 0o600);

    if (packagePlan) {
      write('package.json', packagePlan.packageJson, 0o644);
      write('pnpm-lock.yaml', packagePlan.lockfile, 0o644);
      runPnpm(['install', '--frozen-lockfile']);
      guarded(() => transaction.verify('package.json'));
      guarded(() => transaction.verify('pnpm-lock.yaml'));
    }
    runPnpm(['run', 'build']);
    guarded(() => transaction.complete());
    process.stderr.write(`Channel ${channel} removed; exact backup: ${transaction.backupRoot}\n`);
    return transaction.backupRoot;
  } catch (error) {
    let rollbackError: unknown = null;
    try {
      guarded(() => transaction.restore());
      runPnpm(['install', '--frozen-lockfile']);
      guarded(() => transaction.verify('package.json'));
      guarded(() => transaction.verify('pnpm-lock.yaml'));
      runPnpm(['run', 'build']);
    } catch (restoreFailure) {
      rollbackError = restoreFailure;
    }
    if (rollbackError) {
      throw new Error(
        `Channel uninstall failed (${error instanceof Error ? error.message : String(error)}); ` +
          `rollback also failed (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}). ` +
          `Host remains stopped; restore from ${transaction.backupRoot}`,
      );
    }
    throw new Error(
      `Channel uninstall failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function runChannelUninstall(argv: string[]): void {
  assertChannelUninstallArgv(argv);
  const projectRoot = fs.realpathSync(path.resolve(requiredValue(argv, '--project-root')));
  const channel = parseChannel(requiredValue(argv, '--channel'));
  if (argv.includes('--private-worker')) {
    assertRunningUnderHostMaintenanceLease(projectRoot);
    performProtectedChannelUninstall(projectRoot, channel);
    return;
  }

  runChecked('bash', [path.join(projectRoot, 'stop.sh')], projectRoot);
  runHostMaintenanceOperation(projectRoot, { kind: 'channel-uninstall', channel });
  runTrustedPnpm(runChecked, ['workflow', 'deploy'], projectRoot);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    runChannelUninstall(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
