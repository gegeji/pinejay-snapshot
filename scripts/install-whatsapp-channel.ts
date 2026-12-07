#!/usr/bin/env tsx
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertRunningUnderHostMaintenanceLease } from '../src/shared/host-runtime/maintenance-lock.js';
import { runTrustedPnpm } from '../src/shared/host-runtime/trusted-package-manager.js';
import { createPackageMutationPlan } from './lib/maintenance-package-plan.js';
import { appendExactImport, MaintenanceFileTransaction } from './lib/maintenance-file-transaction.js';

const INSTALL_MANIFEST = 'setup/manifests/whatsapp-install.json';
const INDEX_FILE = 'src/core/channels/index.ts';
const SETUP_DISPATCHER_FILE = 'setup/index.ts';
const PACKAGE_FILE = 'package.json';
const LOCK_FILE = 'pnpm-lock.yaml';
const CHANNEL_REVISION = 'origin/channels';

export const WHATSAPP_DEPENDENCIES = {
  '@whiskeysockets/baileys': '6.17.16',
  qrcode: '1.5.4',
  '@types/qrcode': '1.5.6',
  pino: '9.6.0',
} as const;

interface WhatsAppInstallManifest {
  version: 2;
  remoteFiles: ['src/core/channels/whatsapp.ts'];
  retiredRemoteFiles: ['setup/groups.ts'];
  localLifecycleFiles: ['setup/whatsapp-auth.ts', 'setup/whatsapp-auth-contract.ts'];
}

export interface WhatsAppInstallExecutor {
  run(command: string, args: string[], cwd: string): void;
  output(command: string, args: string[], cwd: string): Buffer;
}

function defaultExecutor(): WhatsAppInstallExecutor {
  return {
    run(command, args, cwd): void {
      const result = spawnSync(command, args, { cwd, stdio: 'inherit', env: process.env });
      if (result.error) throw result.error;
      if (result.status !== 0) {
        throw new Error(`${command} ${args.join(' ')} failed with exit ${String(result.status)}`);
      }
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
    throw new Error(`WhatsApp install target escapes the project root: ${target}`);
  }
  let current = projectRoot;
  for (const segment of relative.split(path.sep).filter(Boolean).slice(0, -1)) {
    current = path.join(current, segment);
    const stat = lstatOrNull(current);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`WhatsApp install target has an unsafe parent directory: ${current}`);
    }
  }
}

function assertSingletonFile(target: string, required: boolean, projectRoot = path.dirname(target)): boolean {
  assertOrdinaryParents(projectRoot, target);
  const stat = lstatOrNull(target);
  if (!stat) {
    if (required) throw new Error(`Required WhatsApp lifecycle file is missing: ${target}`);
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`WhatsApp install target must be an ordinary file: ${target}`);
  }
  if (stat.nlink !== 1) throw new Error(`WhatsApp install target must not be hard-linked: ${target}`);
  return true;
}

function readSingletonFile(target: string): Buffer {
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new Error(`WhatsApp install target must be an ordinary singleton file: ${target}`);
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function readManifest(projectRoot: string): WhatsAppInstallManifest {
  const manifestPath = path.join(projectRoot, INSTALL_MANIFEST);
  assertSingletonFile(manifestPath, true, projectRoot);
  const parsed = JSON.parse(readSingletonFile(manifestPath).toString('utf8')) as WhatsAppInstallManifest;
  const expected: WhatsAppInstallManifest = {
    version: 2,
    remoteFiles: ['src/core/channels/whatsapp.ts'],
    retiredRemoteFiles: ['setup/groups.ts'],
    localLifecycleFiles: ['setup/whatsapp-auth.ts', 'setup/whatsapp-auth-contract.ts'],
  };
  if (JSON.stringify(parsed) !== JSON.stringify(expected)) {
    throw new Error('WhatsApp install manifest does not match the revision-local ownership contract');
  }
  return parsed;
}

function exactImportCount(source: string): number {
  return source.split(/\r?\n/).filter((line) => line.trim() === "import './whatsapp.js';").length;
}

function hasCompleteWhatsAppAdapterContract(contents: Buffer): boolean {
  const source = contents.toString('utf8');
  return (
    /from\s+['"]\.\/channel-registry\.js['"]/.test(source) &&
    /registerChannelAdapter\(\s*['"]whatsapp['"]\s*,/.test(source) &&
    /channelType\s*:\s*['"]whatsapp['"]/.test(source)
  );
}

function dependencyFilesPresent(projectRoot: string): boolean {
  const packageFiles: ReadonlyArray<readonly [string, string]> = [
    ['node_modules/@whiskeysockets/baileys/package.json', WHATSAPP_DEPENDENCIES['@whiskeysockets/baileys']],
    ['node_modules/qrcode/package.json', WHATSAPP_DEPENDENCIES.qrcode],
    ['node_modules/@types/qrcode/package.json', WHATSAPP_DEPENDENCIES['@types/qrcode']],
    ['node_modules/pino/package.json', WHATSAPP_DEPENDENCIES.pino],
  ];
  return packageFiles.every(([relativePath, expectedVersion]) => {
    try {
      const packageFile = fs.realpathSync(path.join(projectRoot, relativePath));
      if (!fs.statSync(packageFile).isFile()) return false;
      const parsed = JSON.parse(fs.readFileSync(packageFile, 'utf8')) as { version?: unknown };
      return parsed.version === expectedVersion;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  });
}

export function classifyWhatsAppInstall(projectRootInput: string): 'installed' | 'needs-install' {
  const projectRoot = fs.realpathSync(path.resolve(projectRootInput));
  const manifest = readManifest(projectRoot);
  for (const relativePath of manifest.localLifecycleFiles) {
    assertSingletonFile(path.join(projectRoot, relativePath), true, projectRoot);
  }
  for (const relativePath of [INDEX_FILE, SETUP_DISPATCHER_FILE, PACKAGE_FILE, LOCK_FILE]) {
    assertSingletonFile(path.join(projectRoot, relativePath), true, projectRoot);
  }
  const adapterPresent = manifest.remoteFiles.every((relativePath) => {
    const target = path.join(projectRoot, relativePath);
    return (
      assertSingletonFile(target, false, projectRoot) && hasCompleteWhatsAppAdapterContract(readSingletonFile(target))
    );
  });
  const retiredFilesAbsent = manifest.retiredRemoteFiles.every(
    (relativePath) => !assertSingletonFile(path.join(projectRoot, relativePath), false, projectRoot),
  );
  const indexSource = readSingletonFile(path.join(projectRoot, INDEX_FILE)).toString('utf8');
  const importCount = exactImportCount(indexSource);
  if (importCount > 1) throw new Error('WhatsApp channel registration appears more than once');
  const setupDispatcher = readSingletonFile(path.join(projectRoot, SETUP_DISPATCHER_FILE)).toString('utf8');
  if (/^\s*(?:['"]?groups['"]?|['"]whatsapp-auth['"])\s*:/m.test(setupDispatcher)) {
    throw new Error('setup/index.ts exposes a retired direct WhatsApp state-writing step');
  }
  const packageJson = JSON.parse(readSingletonFile(path.join(projectRoot, PACKAGE_FILE)).toString('utf8')) as {
    dependencies?: Record<string, string>;
  };
  const exactDependencies = Object.entries(WHATSAPP_DEPENDENCIES).every(
    ([name, version]) => packageJson.dependencies?.[name] === version,
  );
  return adapterPresent &&
    retiredFilesAbsent &&
    importCount === 1 &&
    exactDependencies &&
    dependencyFilesPresent(projectRoot)
    ? 'installed'
    : 'needs-install';
}

export function performProtectedWhatsAppInstall(
  projectRootInput: string,
  executor: WhatsAppInstallExecutor = defaultExecutor(),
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
  if (guarded(() => classifyWhatsAppInstall(projectRoot)) === 'installed') return 'already-installed';
  const manifest = readManifest(projectRoot);
  guarded(() => executor.run('git', ['fetch', 'origin', 'channels'], projectRoot));
  const revision = guarded(() =>
    executor.output('git', ['rev-parse', '--verify', `${CHANNEL_REVISION}^{commit}`], projectRoot),
  )
    .toString('utf8')
    .trim();
  if (!/^[0-9a-f]{40}$/.test(revision)) {
    throw new Error('WhatsApp channel branch did not resolve to one full lowercase commit id');
  }
  const remoteFiles = new Map<string, Buffer>();
  for (const relativePath of manifest.remoteFiles) {
    const contents = guarded(() => executor.output('git', ['show', `${revision}:${relativePath}`], projectRoot));
    if (!hasCompleteWhatsAppAdapterContract(contents)) {
      throw new Error(`Remote WhatsApp adapter is incomplete: ${relativePath}`);
    }
    remoteFiles.set(relativePath, contents);
  }
  const packagePlan = guarded(() =>
    createPackageMutationPlan(projectRoot, { install: WHATSAPP_DEPENDENCIES }, (command, args, cwd) =>
      executor.run(command, args, cwd),
    ),
  );
  const transaction = guarded(
    () =>
      new MaintenanceFileTransaction(
        projectRoot,
        'install-whatsapp',
        [...manifest.remoteFiles, ...manifest.retiredRemoteFiles, INDEX_FILE, PACKAGE_FILE, LOCK_FILE],
        now,
        () => assertLease(projectRoot),
      ),
  );
  const run = (command: string, args: string[]): void => guarded(() => executor.run(command, args, projectRoot));
  const runPnpm = (args: string[]): void => guarded(() => runTrustedPnpm(executor.run, args, projectRoot));
  try {
    for (const [relativePath, contents] of remoteFiles) {
      guarded(() => transaction.write(relativePath, contents, 0o644));
    }
    for (const relativePath of manifest.retiredRemoteFiles) {
      guarded(() => transaction.remove(relativePath));
    }
    const indexSource = readSingletonFile(path.join(projectRoot, INDEX_FILE)).toString('utf8');
    guarded(() => transaction.write(INDEX_FILE, appendExactImport(indexSource, './whatsapp.js'), 0o644));
    guarded(() => transaction.write(PACKAGE_FILE, packagePlan.packageJson, 0o644));
    guarded(() => transaction.write(LOCK_FILE, packagePlan.lockfile, 0o644));
    runPnpm(['install', '--frozen-lockfile']);
    guarded(() => transaction.verify(PACKAGE_FILE));
    guarded(() => transaction.verify(LOCK_FILE));
    runPnpm(['run', 'build']);
    if (guarded(() => classifyWhatsAppInstall(projectRoot)) !== 'installed') {
      throw new Error('WhatsApp installer completed commands without a complete pinned installation');
    }
    guarded(() => transaction.complete());
    process.stderr.write(`WhatsApp adapter installed; exact backup: ${transaction.backupRoot}\n`);
    return 'installed';
  } catch (error) {
    let rollbackError: unknown = null;
    try {
      guarded(() => transaction.restore());
      runPnpm(['install', '--frozen-lockfile']);
      guarded(() => transaction.verify(PACKAGE_FILE));
      guarded(() => transaction.verify(LOCK_FILE));
      runPnpm(['run', 'build']);
    } catch (restoreError) {
      rollbackError = restoreError;
    }
    if (rollbackError) {
      throw new Error(
        `WhatsApp install failed (${error instanceof Error ? error.message : String(error)}); rollback also failed ` +
          `(${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}). ` +
          `Host remains stopped; restore from ${transaction.backupRoot}`,
      );
    }
    throw new Error(
      `WhatsApp install failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function requiredValue(argv: string[], flag: string): string {
  const index = argv.indexOf(flag);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value || value.startsWith('--')) throw new Error(`Missing ${flag}`);
  return value;
}

export function runWhatsAppInstaller(argv: string[]): void {
  const allowed = new Set(['--project-root', '--preflight', '--private-worker']);
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (!allowed.has(argument)) throw new Error(`Unsupported WhatsApp installer argument: ${argument}`);
    if (seen.has(argument)) throw new Error(`Duplicate WhatsApp installer argument: ${argument}`);
    seen.add(argument);
    if (argument === '--project-root') index += 1;
  }
  const projectRoot = fs.realpathSync(path.resolve(requiredValue(argv, '--project-root')));
  const preflight = argv.includes('--preflight');
  const privateWorker = argv.includes('--private-worker');
  if (preflight === privateWorker) throw new Error('Choose exactly one of --preflight or --private-worker');
  if (preflight) {
    process.stdout.write(`${classifyWhatsAppInstall(projectRoot)}\n`);
    return;
  }
  assertRunningUnderHostMaintenanceLease(projectRoot);
  process.stdout.write(`${performProtectedWhatsAppInstall(projectRoot)}\n`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    runWhatsAppInstaller(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
