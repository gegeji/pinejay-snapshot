#!/usr/bin/env tsx
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CHANNEL_INSTALL_MANIFEST,
  type ChannelInstallManifestEntry,
  type ManifestChannel,
} from '../setup/channel-install-manifest.js';
import { runHostMaintenanceOperation } from '../src/shared/host-runtime/maintenance-command.js';
import { assertRunningUnderHostMaintenanceLease } from '../src/shared/host-runtime/maintenance-lock.js';
import { runTrustedPnpm } from '../src/shared/host-runtime/trusted-package-manager.js';
import { createPackageMutationPlan } from './lib/maintenance-package-plan.js';
import {
  envFileContainsAnyKey,
  MaintenanceFileTransaction,
  parseEnvFileValues,
  setEnvValues,
} from './lib/maintenance-file-transaction.js';

const CHANNEL_REVISION = 'origin/channels';
const PACKAGE_FILE = 'package.json';
const LOCK_FILE = 'pnpm-lock.yaml';

export interface ChannelInstallExecutor {
  run(command: string, args: string[], cwd: string): void;
  output(command: string, args: string[], cwd: string): Buffer;
}

function defaultExecutor(): ChannelInstallExecutor {
  return {
    run(command, args, cwd): void {
      const result = spawnSync(command, args, { cwd, stdio: 'inherit', env: process.env });
      if (result.error) throw result.error;
      if (result.status !== 0)
        throw new Error(`${command} ${args.join(' ')} failed with exit ${String(result.status)}`);
    },
    output(command, args, cwd): Buffer {
      return execFileSync(command, args, { cwd, encoding: 'buffer', stdio: ['ignore', 'pipe', 'pipe'] });
    },
  };
}

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function assertOrdinaryParents(projectRoot: string, target: string): void {
  const relative = path.relative(projectRoot, path.resolve(target));
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Channel install target escapes the project root: ${target}`);
  }
  let current = projectRoot;
  for (const segment of relative.split(path.sep).filter(Boolean).slice(0, -1)) {
    current = path.join(current, segment);
    const stat = lstatOrNull(current);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Channel install target has an unsafe parent directory: ${current}`);
    }
  }
}

function readOrdinaryFile(projectRoot: string, relativePath: string, required = true): Buffer | null {
  const target = path.join(projectRoot, relativePath);
  assertOrdinaryParents(projectRoot, target);
  let fd: number;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (!required && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1)
      throw new Error(`Channel install target is not an ordinary singleton file: ${relativePath}`);
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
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

function dependencyVersion(projectRoot: string, packageName: string): string | null {
  const parsed = JSON.parse(readOrdinaryFile(projectRoot, PACKAGE_FILE)!.toString('utf8')) as {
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
    const parsed = JSON.parse(readOrdinaryFile(projectRoot, relative)!.toString('utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function configFor(channel: ManifestChannel): ChannelInstallManifestEntry {
  return CHANNEL_INSTALL_MANIFEST[channel] as ChannelInstallManifestEntry;
}

export function classifyChannelInstall(projectRootInput: string, channel: ManifestChannel): 'installed' | 'absent' {
  const projectRoot = fs.realpathSync(path.resolve(projectRootInput));
  readOrdinaryFile(projectRoot, PACKAGE_FILE);
  readOrdinaryFile(projectRoot, LOCK_FILE);
  const config = configFor(channel);
  for (const requiredLocalFile of config.requiredLocalFiles ?? []) {
    readOrdinaryFile(projectRoot, requiredLocalFile);
  }
  const sourcePresence = config.sourceFiles.map((file) => readOrdinaryFile(projectRoot, file, false) !== null);
  const registrationCounts = config.registrations.map((registration) => {
    const source = readOrdinaryFile(projectRoot, registration.file)!.toString('utf8');
    return exactOccurrenceCount(source, registration.exactText);
  });
  if (registrationCounts.some((count) => count > 1)) {
    throw new Error(`Channel ${channel} registration is duplicated; refusing install`);
  }
  const declaredVersion = config.packageName ? dependencyVersion(projectRoot, config.packageName) : null;
  const moduleVersion = config.packageName ? installedNodeModuleVersion(projectRoot, config.packageName) : null;
  const expectedVersion = config.packageVersion ?? null;
  const installEnv = config.installEnv ?? {};
  const envSource =
    Object.keys(installEnv).length > 0 ? (readOrdinaryFile(projectRoot, '.env', false)?.toString('utf8') ?? '') : '';
  const parsedEnv = parseEnvFileValues(envSource);
  const installEnvReady = Object.entries(installEnv).every(([key, value]) => parsedEnv[key] === value);
  const installed =
    sourcePresence.every(Boolean) &&
    registrationCounts.every((count) => count === 1) &&
    declaredVersion === expectedVersion &&
    moduleVersion === expectedVersion &&
    installEnvReady;
  if (installed) return 'installed';
  const absent =
    sourcePresence.every((present) => !present) &&
    registrationCounts.every((count) => count === 0) &&
    declaredVersion === null &&
    moduleVersion === null &&
    !envFileContainsAnyKey(envSource, Object.keys(installEnv));
  if (absent) return 'absent';
  throw new Error(`Channel ${channel} is partially installed or drifted; refusing mutation before the first write`);
}

function applyRegistration(source: string, registration: ChannelInstallManifestEntry['registrations'][number]): string {
  if (exactOccurrenceCount(source, registration.exactText) !== 0) {
    throw new Error(`Channel registration already exists or is duplicated in ${registration.file}`);
  }
  if (registration.insert.placement === 'append') {
    return `${source}${source.endsWith('\n') || source.length === 0 ? '' : '\n'}${registration.exactText}`;
  }
  if (exactOccurrenceCount(source, registration.insert.anchor) !== 1) {
    throw new Error(`Channel registration anchor is missing or duplicated in ${registration.file}`);
  }
  return source.replace(registration.insert.anchor, `${registration.insert.anchor}${registration.exactText}`);
}

function persistedEnvironment(channel: ManifestChannel, persistEnv: boolean): Record<string, string> {
  const config = configFor(channel);
  const updates: Record<string, string> = { ...(config.installEnv ?? {}) };
  if (!persistEnv) return updates;
  let provided = 0;
  for (const key of config.envKeys) {
    const value = process.env[key];
    if (value !== undefined && value !== '') {
      updates[key] = value;
      provided += 1;
    }
  }
  if (provided === 0 && Object.keys(config.installEnv ?? {}).length === 0) {
    throw new Error(`No declared ${channel} environment values were provided`);
  }
  if (channel === 'discord' && config.envKeys.some((key) => !updates[key])) {
    throw new Error('Discord credential environment is incomplete');
  }
  if (channel === 'telegram' && !/^\d+:[A-Za-z0-9_-]{35,}$/.test(updates.TELEGRAM_BOT_TOKEN ?? '')) {
    throw new Error('Telegram bot token is missing or invalid');
  }
  if (channel === 'teams') {
    for (const key of ['TEAMS_APP_ID', 'TEAMS_APP_PASSWORD', 'TEAMS_APP_TYPE']) {
      if (!updates[key]) throw new Error(`Teams credential environment is incomplete: ${key}`);
    }
    if (updates.TEAMS_APP_TYPE === 'SingleTenant' && !updates.TEAMS_APP_TENANT_ID) {
      throw new Error('TEAMS_APP_TENANT_ID is required for SingleTenant');
    }
  }
  return updates;
}

function prepareMatrixEsmExtensionPatch(projectRoot: string): { relativePath: string; contents: string } {
  const packageJson = fs.realpathSync(
    path.join(projectRoot, 'node_modules', '@beeper/chat-adapter-matrix', 'package.json'),
  );
  const target = fs.realpathSync(path.join(path.dirname(packageJson), 'dist/index.js'));
  const relativePath = path.relative(projectRoot, target);
  if (
    relativePath === '..' ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath) ||
    (relativePath !== 'node_modules' && !relativePath.startsWith(`node_modules${path.sep}`))
  ) {
    throw new Error(`Matrix compatibility patch target escapes node_modules: ${target}`);
  }
  const source = readOrdinaryFile(projectRoot, relativePath)!.toString('utf8');
  const contents = source.replace(/from "(matrix-js-sdk\/lib\/[^"]+?)(?<!\.js)"/g, 'from "$1.js"');
  if (contents === source) {
    throw new Error('Matrix adapter contains no unpatched matrix-js-sdk ESM imports');
  }
  return { relativePath, contents };
}

export function performProtectedChannelInstall(
  projectRootInput: string,
  channel: ManifestChannel,
  persistEnv = false,
  executor: ChannelInstallExecutor = defaultExecutor(),
  now = new Date(),
  assertLease: (projectRoot: string) => void = assertRunningUnderHostMaintenanceLease,
): 'installed' | 'already-installed' {
  const projectRoot = fs.realpathSync(path.resolve(projectRootInput));
  const guarded = <T>(operation: () => T): T => {
    assertLease(projectRoot);
    try {
      return operation();
    } finally {
      assertLease(projectRoot);
    }
  };
  const config = configFor(channel);
  const envUpdates = persistedEnvironment(channel, persistEnv);
  const initialState = guarded(() => classifyChannelInstall(projectRoot, channel));
  if (initialState === 'installed') {
    if (Object.keys(envUpdates).length === 0) return 'already-installed';
    const envSource = readOrdinaryFile(projectRoot, '.env', false)?.toString('utf8') ?? '';
    const nextEnv = setEnvValues(envSource, envUpdates);
    if (nextEnv === envSource) return 'already-installed';
    const transaction = new MaintenanceFileTransaction(projectRoot, `configure-channel-${channel}`, ['.env'], now, () =>
      assertLease(projectRoot),
    );
    try {
      transaction.write('.env', nextEnv, 0o600);
      transaction.complete();
      return 'already-installed';
    } catch (error) {
      try {
        transaction.restore();
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `Channel ${channel} configuration failed (${error instanceof Error ? error.message : String(error)}); ` +
            `rollback also failed (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}). ` +
            `Host remains stopped; restore from ${transaction.backupRoot}`,
        );
      }
      throw new Error(
        `Channel ${channel} configuration failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  guarded(() => executor.run('git', ['fetch', 'origin', 'channels'], projectRoot));
  const revision = guarded(() =>
    executor.output('git', ['rev-parse', '--verify', `${CHANNEL_REVISION}^{commit}`], projectRoot),
  )
    .toString('utf8')
    .trim();
  if (!/^[0-9a-f]{40}$/.test(revision)) {
    throw new Error('Channel branch did not resolve to one full lowercase commit id');
  }
  const remoteFiles = new Map<string, Buffer>();
  for (const relativePath of config.sourceFiles) {
    remoteFiles.set(
      relativePath,
      guarded(() => executor.output('git', ['show', `${revision}:${relativePath}`], projectRoot)),
    );
  }
  const registrationWrites = new Map<string, string>();
  for (const registration of config.registrations) {
    const source =
      registrationWrites.get(registration.file) ?? readOrdinaryFile(projectRoot, registration.file)!.toString('utf8');
    registrationWrites.set(registration.file, applyRegistration(source, registration));
  }
  const envSource =
    Object.keys(envUpdates).length > 0 ? (readOrdinaryFile(projectRoot, '.env', false)?.toString('utf8') ?? '') : null;
  const packageName = config.packageName;
  const packageVersion = config.packageVersion;
  const packagePlan =
    packageName && packageVersion
      ? guarded(() =>
          createPackageMutationPlan(projectRoot, { install: { [packageName]: packageVersion } }, (command, args, cwd) =>
            executor.run(command, args, cwd),
          ),
        )
      : null;
  if (guarded(() => classifyChannelInstall(projectRoot, channel)) !== 'absent') {
    throw new Error(`Channel ${channel} changed while its install was being planned`);
  }

  const trackedFiles = [
    ...config.sourceFiles,
    ...config.registrations.map((registration) => registration.file),
    ...(envSource === null ? [] : ['.env']),
    PACKAGE_FILE,
    LOCK_FILE,
  ];
  const transaction = new MaintenanceFileTransaction(projectRoot, `install-channel-${channel}`, trackedFiles, now, () =>
    assertLease(projectRoot),
  );
  let postInstallTransaction: MaintenanceFileTransaction | null = null;
  const runPnpm = (args: string[]): void => guarded(() => runTrustedPnpm(executor.run, args, projectRoot));
  try {
    for (const [relativePath, contents] of remoteFiles) transaction.write(relativePath, contents, 0o644);
    for (const [relativePath, contents] of registrationWrites) transaction.write(relativePath, contents, 0o644);
    if (envSource !== null) transaction.write('.env', setEnvValues(envSource, envUpdates), 0o600);
    if (packagePlan) {
      transaction.write(PACKAGE_FILE, packagePlan.packageJson, 0o644);
      transaction.write(LOCK_FILE, packagePlan.lockfile, 0o644);
      runPnpm(['install', '--frozen-lockfile']);
      transaction.verify(PACKAGE_FILE);
      transaction.verify(LOCK_FILE);
    }
    if (config.postInstall === 'matrix-esm-extension-patch') {
      const patch = guarded(() => prepareMatrixEsmExtensionPatch(projectRoot));
      postInstallTransaction = guarded(
        () =>
          new MaintenanceFileTransaction(projectRoot, `patch-channel-${channel}`, [patch.relativePath], now, () =>
            assertLease(projectRoot),
          ),
      );
      postInstallTransaction.write(patch.relativePath, patch.contents);
    }
    runPnpm(['run', 'build']);
    if (packageName && installedNodeModuleVersion(projectRoot, packageName) !== packageVersion) {
      throw new Error(`Installed ${packageName} does not match ${packageVersion}`);
    }
    guarded(() =>
      MaintenanceFileTransaction.completeAll(
        postInstallTransaction === null ? [transaction] : [transaction, postInstallTransaction],
      ),
    );
    return 'installed';
  } catch (error) {
    let rollbackError: unknown = null;
    try {
      if (postInstallTransaction) guarded(() => postInstallTransaction!.restore());
      transaction.restore();
      runPnpm(['install', '--frozen-lockfile']);
      transaction.verify(PACKAGE_FILE);
      transaction.verify(LOCK_FILE);
      runPnpm(['run', 'build']);
    } catch (restoreFailure) {
      rollbackError = restoreFailure;
    }
    if (rollbackError) {
      throw new Error(
        `Channel ${channel} install failed (${error instanceof Error ? error.message : String(error)}); ` +
          `rollback also failed (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}). ` +
          `Host remains stopped; restore from ${[transaction.backupRoot, postInstallTransaction?.backupRoot]
            .filter(Boolean)
            .join(' and ')}`,
      );
    }
    throw new Error(
      `Channel ${channel} install failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function parseChannel(value: string): ManifestChannel {
  if (!Object.hasOwn(CHANNEL_INSTALL_MANIFEST, value)) throw new Error(`Unsupported channel install: ${value}`);
  return value as ManifestChannel;
}

function requiredValue(argv: string[], flag: string): string {
  const index = argv.indexOf(flag);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value || value.startsWith('--')) throw new Error(`Missing ${flag}`);
  return value;
}

export function runChannelInstall(argv: string[]): void {
  const valueFlags = new Set(['--project-root', '--channel']);
  const booleanFlags = new Set(['--preflight', '--maintenance-operation', '--private-worker', '--persist-env']);
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!valueFlags.has(arg) && !booleanFlags.has(arg)) throw new Error(`Unsupported channel-install argument: ${arg}`);
    if (seen.has(arg)) throw new Error(`Duplicate channel-install argument: ${arg}`);
    seen.add(arg);
    if (valueFlags.has(arg)) {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`Missing ${arg}`);
      index += 1;
    }
  }
  const projectRoot = fs.realpathSync(path.resolve(requiredValue(argv, '--project-root')));
  const channel = parseChannel(requiredValue(argv, '--channel'));
  const preflight = argv.includes('--preflight');
  const maintenanceOperation = argv.includes('--maintenance-operation');
  const worker = argv.includes('--private-worker');
  if ([preflight, maintenanceOperation, worker].filter(Boolean).length !== 1) {
    throw new Error('Specify exactly one of --preflight, --maintenance-operation or --private-worker');
  }
  const persistEnv = argv.includes('--persist-env');
  if (preflight) {
    persistedEnvironment(channel, persistEnv);
    process.stdout.write(`${classifyChannelInstall(projectRoot, channel)}\n`);
    return;
  }
  if (maintenanceOperation) {
    runHostMaintenanceOperation(projectRoot, { kind: 'channel-install', channel, persistEnv });
    return;
  }
  assertRunningUnderHostMaintenanceLease(projectRoot);
  process.stdout.write(`${performProtectedChannelInstall(projectRoot, channel, persistEnv)}\n`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    runChannelInstall(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
