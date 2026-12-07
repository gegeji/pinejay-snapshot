#!/usr/bin/env tsx
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  runHostMaintenanceOperation,
  type HostMaintenanceOperation,
} from '../src/shared/host-runtime/maintenance-command.js';
import { assertRunningUnderHostMaintenanceLease } from '../src/shared/host-runtime/maintenance-lock.js';
import { runTrustedPnpm } from '../src/shared/host-runtime/trusted-package-manager.js';
import {
  appendExactImport,
  MaintenanceFileTransaction,
  removeExactImport,
  setEnvValues,
} from './lib/maintenance-file-transaction.js';
import { createPackageMutationPlan } from './lib/maintenance-package-plan.js';

export type OptionalFeatureOperation =
  | 'install-emacs'
  | 'remove-emacs'
  | 'install-dashboard'
  | 'remove-dashboard'
  | 'install-statusbar'
  | 'remove-statusbar';
export interface OptionalFeatureCommandExecutor {
  run(command: string, args: string[], cwd: string): void;
  output(command: string, args: string[], cwd: string): string;
}

const DASHBOARD_BEGIN = '  // BEGIN NANOCLAW OPTIONAL DASHBOARD (managed by scripts/optional-feature-maintenance.ts)';
const DASHBOARD_END = '  // END NANOCLAW OPTIONAL DASHBOARD';

function requiredValue(argv: string[], flag: string): string {
  const index = argv.indexOf(flag);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value || value.startsWith('--')) throw new Error(`Missing ${flag}`);
  return value;
}

function assertOptionalFeatureArgv(argv: string[]): void {
  const valueFlags = new Set([
    '--project-root',
    '--operation',
    '--emacs-port',
    '--emacs-platform-id',
    '--dashboard-port',
  ]);
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === '--private-worker') {
      if (seen.has(argument)) throw new Error(`Duplicate argument: ${argument}`);
      seen.add(argument);
      continue;
    }
    if (!valueFlags.has(argument)) throw new Error(`Unsupported optional-feature argument: ${argument}`);
    if (seen.has(argument)) throw new Error(`Duplicate argument: ${argument}`);
    seen.add(argument);
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`Missing ${argument}`);
    index += 1;
  }
}

function parseOperation(value: string): OptionalFeatureOperation {
  if (
    ![
      'install-emacs',
      'remove-emacs',
      'install-dashboard',
      'remove-dashboard',
      'install-statusbar',
      'remove-statusbar',
    ].includes(value)
  ) {
    throw new Error(`Unsupported optional-feature operation: ${value}`);
  }
  return value as OptionalFeatureOperation;
}

interface ExternalFileSnapshot {
  existed: boolean;
  contents?: Buffer;
  mode?: number;
}

function externalFileSnapshot(target: string): ExternalFileSnapshot {
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
      throw new Error(`Status-bar target is not an ordinary singleton file: ${target}`);
    }
    return { existed: true, contents: fs.readFileSync(target), mode: stat.mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { existed: false };
    throw error;
  }
}

function writeExternalFile(target: string, contents: string | Buffer, mode: number): void {
  const parent = path.dirname(target);
  const parentStat = fs.lstatSync(parent);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error(`Status-bar LaunchAgents path is not an ordinary directory: ${parent}`);
  }
  const temporary = path.join(parent, `.${path.basename(target)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(temporary, contents, { flag: 'wx', mode });
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function restoreExternalFile(target: string, snapshot: ExternalFileSnapshot): void {
  if (snapshot.existed) {
    writeExternalFile(target, snapshot.contents!, snapshot.mode!);
    return;
  }
  const current = externalFileSnapshot(target);
  if (current.existed) fs.unlinkSync(target);
}

function escapedXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function statusbarPlist(projectRoot: string, homeDirectory: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>io.nanoclaw.statusbar</string>
  <key>ProgramArguments</key><array><string>${escapedXml(path.join(projectRoot, 'data/statusbar/bin/statusbar'))}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>EnvironmentVariables</key><dict>
    <key>HOME</key><string>${escapedXml(homeDirectory)}</string>
    <key>NANOCLAW_PROJECT_ROOT</key><string>${escapedXml(projectRoot)}</string>
  </dict>
  <key>StandardOutPath</key><string>${escapedXml(path.join(projectRoot, 'logs/statusbar.log'))}</string>
  <key>StandardErrorPath</key><string>${escapedXml(path.join(projectRoot, 'logs/statusbar.error.log'))}</string>
</dict>
</plist>
`;
}

function processErrorOutput(error: unknown): string {
  if (!error || typeof error !== 'object') return String(error);
  const value = error as { message?: string; stderr?: string | Buffer };
  return `${value.message ?? ''}\n${Buffer.isBuffer(value.stderr) ? value.stderr.toString('utf8') : (value.stderr ?? '')}`;
}

function bootoutStatusbarIfLoaded(executor: OptionalFeatureCommandExecutor, projectRoot: string, domain: string): void {
  try {
    executor.output('launchctl', ['print', domain], projectRoot);
  } catch (error) {
    if (/Could not find service|service not found/i.test(processErrorOutput(error))) return;
    throw error;
  }
  executor.run('launchctl', ['bootout', domain], projectRoot);
}

function performProtectedStatusbarOperation(
  projectRoot: string,
  operation: 'install-statusbar' | 'remove-statusbar',
  executor: OptionalFeatureCommandExecutor,
  options: { now?: Date; homeDirectory?: string },
  assertLease: (projectRoot: string) => void,
): string {
  if (process.platform !== 'darwin' && options.homeDirectory === undefined) {
    throw new Error('The NanoClaw status bar is supported only on macOS');
  }
  const guarded = <T>(action: () => T): T => {
    assertLease(projectRoot);
    try {
      return action();
    } finally {
      assertLease(projectRoot);
    }
  };
  const homeDirectory = path.resolve(options.homeDirectory ?? os.userInfo().homedir);
  const launchAgents = path.join(homeDirectory, 'Library', 'LaunchAgents');
  guarded(() => fs.mkdirSync(launchAgents, { recursive: true, mode: 0o700 }));
  const launchAgentsStat = fs.lstatSync(launchAgents);
  if (launchAgentsStat.isSymbolicLink() || !launchAgentsStat.isDirectory()) {
    throw new Error(`Status-bar LaunchAgents path is not an ordinary directory: ${launchAgents}`);
  }
  const currentPlist = path.join(launchAgents, 'io.nanoclaw.statusbar.plist');
  const legacyPlist = path.join(launchAgents, 'com.nanoclaw.statusbar.plist');
  const currentSnapshot = guarded(() => externalFileSnapshot(currentPlist));
  const legacySnapshot = guarded(() => externalFileSnapshot(legacyPlist));
  const transaction = guarded(
    () =>
      new MaintenanceFileTransaction(
        projectRoot,
        operation,
        [
          'data/statusbar/bin/statusbar',
          'data/statusbar/io.nanoclaw.statusbar.plist',
          'data/statusbar/legacy/com.nanoclaw.statusbar.plist',
        ],
        options.now ?? new Date(),
        () => assertLease(projectRoot),
      ),
  );
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('Could not determine the current macOS user id');
  const currentDomain = `gui/${uid}/io.nanoclaw.statusbar`;
  const legacyDomain = `gui/${uid}/com.nanoclaw.statusbar`;
  let compileDirectory: string | undefined;
  try {
    if (operation === 'install-statusbar') {
      const agentsSource = path.join(projectRoot, '.agents/skills/add-macos-statusbar/add/src/statusbar.swift');
      const claudeSource = path.join(projectRoot, '.claude/skills/add-macos-statusbar/add/src/statusbar.swift');
      const source = guarded(() => fs.readFileSync(agentsSource));
      if (!source.equals(guarded(() => fs.readFileSync(claudeSource)))) {
        throw new Error('Status-bar Swift sources are not byte-identical across skill mirrors');
      }
      if (legacySnapshot.existed) {
        guarded(() => bootoutStatusbarIfLoaded(executor, projectRoot, legacyDomain));
        guarded(() =>
          transaction.write('data/statusbar/legacy/com.nanoclaw.statusbar.plist', legacySnapshot.contents!, 0o600),
        );
        guarded(() => fs.unlinkSync(legacyPlist));
      }
      guarded(() => bootoutStatusbarIfLoaded(executor, projectRoot, currentDomain));
      compileDirectory = guarded(() => fs.mkdtempSync(path.join(projectRoot, 'data/statusbar/', '.compile-')));
      const compiled = path.join(compileDirectory, 'statusbar');
      guarded(() => executor.run('xcrun', ['swiftc', '-O', '-o', compiled, agentsSource], projectRoot));
      const compiledBytes = guarded(() => fs.readFileSync(compiled));
      guarded(() => transaction.write('data/statusbar/bin/statusbar', compiledBytes, 0o700));
      const plist = statusbarPlist(projectRoot, homeDirectory);
      guarded(() => transaction.write('data/statusbar/io.nanoclaw.statusbar.plist', plist, 0o600));
      guarded(() => writeExternalFile(currentPlist, plist, 0o600));
      guarded(() => fs.mkdirSync(path.join(projectRoot, 'logs'), { recursive: true, mode: 0o700 }));
      guarded(() => executor.run('launchctl', ['bootstrap', `gui/${uid}`, currentPlist], projectRoot));
      guarded(() => executor.run('launchctl', ['kickstart', currentDomain], projectRoot));
    } else {
      guarded(() => bootoutStatusbarIfLoaded(executor, projectRoot, currentDomain));
      if (currentSnapshot.existed) guarded(() => fs.unlinkSync(currentPlist));
      guarded(() => transaction.remove('data/statusbar/bin/statusbar'));
      guarded(() => transaction.remove('data/statusbar/io.nanoclaw.statusbar.plist'));
    }
    transaction.complete();
    process.stderr.write(`${operation} completed; exact backup: ${transaction.backupRoot}\n`);
    return transaction.backupRoot;
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    try {
      guarded(() => restoreExternalFile(currentPlist, currentSnapshot));
      guarded(() => restoreExternalFile(legacyPlist, legacySnapshot));
    } catch (restoreError) {
      rollbackErrors.push(restoreError);
    }
    try {
      guarded(() => transaction.restore());
    } catch (restoreError) {
      rollbackErrors.push(restoreError);
    }
    if (rollbackErrors.length > 0) {
      throw new AggregateError(
        [error, ...rollbackErrors],
        `${operation} failed and exact rollback was incomplete; Host remains stopped`,
      );
    }
    throw new Error(
      `${operation} failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    if (compileDirectory) guarded(() => fs.rmSync(compileDirectory!, { recursive: true, force: true }));
  }
}

function defaultExecutor(): OptionalFeatureCommandExecutor {
  return {
    run(command, args, cwd) {
      const result = spawnSync(command, args, { cwd, stdio: 'inherit', env: process.env });
      if (result.error) throw result.error;
      if (result.status !== 0)
        throw new Error(`${command} ${args.join(' ')} failed with exit ${String(result.status)}`);
    },
    output(command, args, cwd) {
      return execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    },
  };
}

function envMap(source: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const line of source.split(/\r?\n/)) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (match) result.set(match[1], match[2]);
  }
  return result;
}

function validatePort(value: string, key: string): string {
  if (!/^\d{1,5}$/.test(value)) throw new Error(`${key} must be an integer port`);
  const port = Number(value);
  if (port < 1 || port > 65535) throw new Error(`${key} is outside 1..65535`);
  return String(port);
}

function validatePlatformId(value: string): string {
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(value)) throw new Error('EMACS_PLATFORM_ID contains unsupported characters');
  return value;
}

function dependencyIsDeclared(projectRoot: string, packageName: string): boolean {
  const parsed = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  return Boolean(parsed.dependencies?.[packageName] || parsed.devDependencies?.[packageName]);
}

function removeDashboardBlock(source: string): string {
  const begin = source.indexOf(DASHBOARD_BEGIN);
  const end = source.indexOf(DASHBOARD_END);
  if (begin < 0 && end < 0) return source;
  if (begin < 0 || end < begin) throw new Error('Dashboard managed block is incomplete; refusing source edit');
  const after = source.indexOf('\n', end);
  return `${source.slice(0, begin)}${after < 0 ? '' : source.slice(after + 1)}`;
}

function addDashboardBlock(source: string): string {
  if (source.includes(DASHBOARD_BEGIN) && source.includes(DASHBOARD_END)) return source;
  if (source.includes(DASHBOARD_BEGIN) || source.includes(DASHBOARD_END)) {
    throw new Error('Dashboard managed block is incomplete; refusing source edit');
  }
  const anchor = '  await startRuntimeBoardListener();';
  const index = source.indexOf(anchor);
  if (index < 0 || source.indexOf(anchor, index + 1) >= 0) {
    throw new Error('Could not locate the unique dashboard startup anchor');
  }
  const block =
    `${DASHBOARD_BEGIN}\n` +
    `  const optionalDashboardEnv = readEnvFile(['DASHBOARD_SECRET', 'DASHBOARD_PORT']);\n` +
    `  const optionalDashboardSecret = process.env.DASHBOARD_SECRET || optionalDashboardEnv.DASHBOARD_SECRET;\n` +
    `  const optionalDashboardPort = Number(process.env.DASHBOARD_PORT || optionalDashboardEnv.DASHBOARD_PORT || '3100');\n` +
    `  if (optionalDashboardSecret) {\n` +
    `    const { startDashboard } = await import('@nanoco/nanoclaw-dashboard');\n` +
    `    const { startDashboardPusher, stopDashboardPusher } = await import('./dashboard-pusher.js');\n` +
    `    await hostResources.start(\n` +
    `      'optional NanoCo dashboard',\n` +
    `      () => {\n` +
    `        const server = startDashboard({ port: optionalDashboardPort, secret: optionalDashboardSecret });\n` +
    `        startDashboardPusher({ port: optionalDashboardPort, secret: optionalDashboardSecret, intervalMs: 60_000 });\n` +
    `        return server;\n` +
    `      },\n` +
    `      async (server) => {\n` +
    `        stopDashboardPusher();\n` +
    `        const close = (server as unknown as { close?: (callback: (error?: Error) => void) => void })?.close;\n` +
    `        if (close) await new Promise<void>((resolve, reject) => close.call(server, (error) => error ? reject(error) : resolve()));\n` +
    `      },\n` +
    `    );\n` +
    `  }\n` +
    `${DASHBOARD_END}\n\n`;
  return `${source.slice(0, index)}${block}${source.slice(index)}`;
}

function currentEnv(projectRoot: string): { path: string; source: string; values: Map<string, string> } {
  const envPath = path.join(projectRoot, '.env');
  const source = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  return { path: envPath, source, values: envMap(source) };
}

export function performProtectedOptionalFeatureOperation(
  projectRootInput: string,
  operation: OptionalFeatureOperation,
  executor: OptionalFeatureCommandExecutor = defaultExecutor(),
  options: {
    emacsPort?: string;
    emacsPlatformId?: string;
    dashboardPort?: string;
    now?: Date;
    homeDirectory?: string;
  } = {},
  assertLease: (projectRoot: string) => void = assertRunningUnderHostMaintenanceLease,
): string {
  const projectRoot = fs.realpathSync(path.resolve(projectRootInput));
  if (operation === 'install-statusbar' || operation === 'remove-statusbar') {
    return performProtectedStatusbarOperation(projectRoot, operation, executor, options, assertLease);
  }
  const guarded = <T>(action: () => T): T => {
    assertLease(projectRoot);
    try {
      return action();
    } finally {
      assertLease(projectRoot);
    }
  };
  const isEmacs = operation.endsWith('emacs');
  const install = operation.startsWith('install-');
  const dashboardPackage = '@nanoco/nanoclaw-dashboard';
  const packageDeclared = !isEmacs && dependencyIsDeclared(projectRoot, dashboardPackage);
  const packagePlan =
    !isEmacs && install !== packageDeclared
      ? guarded(() =>
          createPackageMutationPlan(
            projectRoot,
            install ? { install: { [dashboardPackage]: 'latest' } } : { remove: [dashboardPackage] },
            (command, args, cwd) => executor.run(command, args, cwd),
          ),
        )
      : null;
  const trackedFiles = isEmacs
    ? [
        'src/core/channels/emacs.ts',
        'src/core/channels/emacs.test.ts',
        'emacs/nanoclaw.el',
        'src/core/channels/index.ts',
        '.env',
      ]
    : ['src/dashboard-pusher.ts', 'src/index.ts', '.env', 'package.json', 'pnpm-lock.yaml'];
  const transaction = guarded(
    () =>
      new MaintenanceFileTransaction(projectRoot, operation, trackedFiles, options.now ?? new Date(), () =>
        assertLease(projectRoot),
      ),
  );
  const write = (target: string, contents: string | Buffer, mode?: number): void => {
    guarded(() => transaction.write(target, contents, mode));
  };
  const remove = (target: string): void => guarded(() => transaction.remove(target));
  const run = (command: string, args: string[]): void => guarded(() => executor.run(command, args, projectRoot));
  const runPnpm = (args: string[]): void => guarded(() => runTrustedPnpm(executor.run, args, projectRoot));
  let packageChanged = false;

  try {
    const env = currentEnv(projectRoot);
    if (operation === 'install-emacs') {
      run('git', ['fetch', 'origin', 'channels']);
      for (const [revisionPath, target] of [
        ['src/core/channels/emacs.ts', 'src/core/channels/emacs.ts'],
        ['src/core/channels/emacs.test.ts', 'src/core/channels/emacs.test.ts'],
        ['emacs/nanoclaw.el', 'emacs/nanoclaw.el'],
      ] as const) {
        const contents = guarded(() =>
          executor.output('git', ['show', `origin/channels:${revisionPath}`], projectRoot),
        );
        write(target, contents, 0o644);
      }
      const indexSource = fs.readFileSync(path.join(projectRoot, 'src/core/channels/index.ts'), 'utf8');
      write('src/core/channels/index.ts', appendExactImport(indexSource, './emacs.js'));
      write(
        '.env',
        setEnvValues(env.source, {
          EMACS_ENABLED: 'true',
          EMACS_CHANNEL_PORT: validatePort(
            options.emacsPort ?? env.values.get('EMACS_CHANNEL_PORT') ?? '8766',
            'EMACS_CHANNEL_PORT',
          ),
          EMACS_AUTH_TOKEN: env.values.get('EMACS_AUTH_TOKEN') || randomBytes(24).toString('hex'),
          EMACS_PLATFORM_ID: validatePlatformId(
            options.emacsPlatformId ?? env.values.get('EMACS_PLATFORM_ID') ?? 'default',
          ),
        }),
        0o600,
      );
    } else if (operation === 'remove-emacs') {
      remove('src/core/channels/emacs.ts');
      remove('src/core/channels/emacs.test.ts');
      remove('emacs/nanoclaw.el');
      const indexSource = fs.readFileSync(path.join(projectRoot, 'src/core/channels/index.ts'), 'utf8');
      write('src/core/channels/index.ts', removeExactImport(indexSource, './emacs.js'));
      write(
        '.env',
        setEnvValues(env.source, {
          EMACS_ENABLED: null,
          EMACS_CHANNEL_PORT: null,
          EMACS_AUTH_TOKEN: null,
          EMACS_PLATFORM_ID: null,
        }),
        0o600,
      );
    } else if (operation === 'install-dashboard') {
      const agentsResource = path.join(projectRoot, '.agents/skills/add-dashboard/resources/dashboard-pusher.ts');
      const claudeResource = path.join(projectRoot, '.claude/skills/add-dashboard/resources/dashboard-pusher.ts');
      const agentsContents = fs.readFileSync(agentsResource);
      const claudeContents = fs.readFileSync(claudeResource);
      if (!agentsContents.equals(claudeContents)) throw new Error('Dashboard skill resources are not byte-identical');
      const adapted = agentsContents
        .toString('utf8')
        .replace("'./db/agent-destinations.js'", "'./modules/agent-to-agent/db/agent-destinations.js'")
        .replace("'./db/agent-group-members.js'", "'./modules/permissions/db/agent-group-members.js'")
        .replace("'./db/users.js'", "'./modules/permissions/db/users.js'")
        .replace("'./db/user-roles.js'", "'./modules/permissions/db/user-roles.js'")
        .replace("'./db/user-dms.js'", "'./modules/permissions/db/user-dms.js'");
      write('src/dashboard-pusher.ts', adapted, 0o644);
      write('src/index.ts', addDashboardBlock(fs.readFileSync(path.join(projectRoot, 'src/index.ts'), 'utf8')));
      write(
        '.env',
        setEnvValues(env.source, {
          DASHBOARD_SECRET: env.values.get('DASHBOARD_SECRET') || `nc-${randomBytes(24).toString('hex')}`,
          DASHBOARD_PORT: validatePort(
            options.dashboardPort ?? env.values.get('DASHBOARD_PORT') ?? '3100',
            'DASHBOARD_PORT',
          ),
        }),
        0o600,
      );
      if (packagePlan) {
        packageChanged = true;
        write('package.json', packagePlan.packageJson, 0o644);
        write('pnpm-lock.yaml', packagePlan.lockfile, 0o644);
        runPnpm(['install', '--frozen-lockfile']);
        guarded(() => transaction.verify('package.json'));
        guarded(() => transaction.verify('pnpm-lock.yaml'));
      }
    } else {
      remove('src/dashboard-pusher.ts');
      write('src/index.ts', removeDashboardBlock(fs.readFileSync(path.join(projectRoot, 'src/index.ts'), 'utf8')));
      write('.env', setEnvValues(env.source, { DASHBOARD_SECRET: null, DASHBOARD_PORT: null }), 0o600);
      if (packagePlan) {
        packageChanged = true;
        write('package.json', packagePlan.packageJson, 0o644);
        write('pnpm-lock.yaml', packagePlan.lockfile, 0o644);
        runPnpm(['install', '--frozen-lockfile']);
        guarded(() => transaction.verify('package.json'));
        guarded(() => transaction.verify('pnpm-lock.yaml'));
      }
    }

    runPnpm(['run', 'build']);
    transaction.complete();
    process.stderr.write(`${operation} completed; exact backup: ${transaction.backupRoot}\n`);
    return transaction.backupRoot;
  } catch (error) {
    let rollbackError: unknown = null;
    try {
      guarded(() => transaction.restore());
      if (packageChanged) {
        runPnpm(['install', '--frozen-lockfile']);
        guarded(() => transaction.verify('package.json'));
        guarded(() => transaction.verify('pnpm-lock.yaml'));
      }
      runPnpm(['run', 'build']);
    } catch (restoreFailure) {
      rollbackError = restoreFailure;
    }
    if (rollbackError) {
      throw new Error(
        `${operation} failed (${error instanceof Error ? error.message : String(error)}); rollback also failed ` +
          `(${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}). ` +
          `Host remains stopped; restore from ${transaction.backupRoot}`,
      );
    }
    throw new Error(
      `${operation} failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function runOptionalFeatureMaintenance(argv: string[]): void {
  assertOptionalFeatureArgv(argv);
  const projectRoot = fs.realpathSync(path.resolve(requiredValue(argv, '--project-root')));
  const operation = parseOperation(requiredValue(argv, '--operation'));
  const emacsPort = argv.includes('--emacs-port') ? requiredValue(argv, '--emacs-port') : undefined;
  const emacsPlatformId = argv.includes('--emacs-platform-id') ? requiredValue(argv, '--emacs-platform-id') : undefined;
  const dashboardPort = argv.includes('--dashboard-port') ? requiredValue(argv, '--dashboard-port') : undefined;
  const options = {
    emacsPort: emacsPort === undefined ? undefined : validatePort(emacsPort, 'EMACS_CHANNEL_PORT'),
    emacsPlatformId: emacsPlatformId === undefined ? undefined : validatePlatformId(emacsPlatformId),
    dashboardPort: dashboardPort === undefined ? undefined : validatePort(dashboardPort, 'DASHBOARD_PORT'),
  };
  if (operation !== 'install-emacs' && (options.emacsPort || options.emacsPlatformId)) {
    throw new Error('Emacs configuration arguments are valid only for install-emacs');
  }
  if (operation !== 'install-dashboard' && options.dashboardPort) {
    throw new Error('Dashboard configuration arguments are valid only for install-dashboard');
  }
  if (argv.includes('--private-worker')) {
    assertRunningUnderHostMaintenanceLease(projectRoot);
    performProtectedOptionalFeatureOperation(projectRoot, operation, defaultExecutor(), options);
    return;
  }

  defaultExecutor().run('bash', [path.join(projectRoot, 'stop.sh')], projectRoot);
  let maintenanceOperation: HostMaintenanceOperation;
  if (operation === 'install-emacs') {
    maintenanceOperation = {
      kind: 'optional-feature',
      operation,
      ...(emacsPort === undefined ? {} : { emacsPort }),
      ...(emacsPlatformId === undefined ? {} : { emacsPlatformId }),
    };
  } else if (operation === 'install-dashboard') {
    maintenanceOperation = {
      kind: 'optional-feature',
      operation,
      ...(dashboardPort === undefined ? {} : { dashboardPort }),
    };
  } else {
    maintenanceOperation = { kind: 'optional-feature', operation };
  }
  runHostMaintenanceOperation(projectRoot, maintenanceOperation);
  runTrustedPnpm(defaultExecutor().run, ['workflow', 'deploy'], projectRoot);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    runOptionalFeatureMaintenance(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
