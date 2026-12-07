import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { parseEnvContent } from '../../src/shared/env.js';
import {
  REHEARSAL_ALLOWED_ENV_KEYS,
  REHEARSAL_HOME_DIRNAME,
  rehearsalBasePath,
} from '../../src/shared/runtime/rehearsal-mode.js';
import {
  readStorageRootsConfig,
  storageConfigDir,
  storageRootsPath,
  physicalPath,
  writeStorageRootsConfig,
  type StorageRootsConfig,
} from '../../src/shared/storage/roots-config.js';

import { applyRehearsalMachineSettings, probeMacChromium } from './rehearsal-machine-settings.js';

export interface RehearsalCommandOptions {
  home: string;
  run: (command: string, args: string[], cwd: string) => void;
  hostProcessRunning: (checkout: string) => boolean;
  log: (message: string) => void;
}

export interface RehearsalRebuildOptions extends RehearsalCommandOptions {
  codeRoot: string;
  verificationCheckout: boolean;
  offline: boolean;
  noStart: boolean;
  probeMachineSetting?: (key: string) => string | undefined;
  afterStep?: (step: string) => void;
}

export function removeInside(base: string, target: string): void {
  const relative = path.relative(base, target);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`refusing to remove ${target}: not inside ${base}`);
  }
  fs.rmSync(target, { recursive: true, force: true });
}

/**
 * Clone the directory `from` so that `to` holds exactly its entries.
 *
 * `cp -R from to` copies INTO `to` when `to` already exists, which produces
 * `to/<basename of from>`. Removing `to` first is not enough: anything that
 * resolves the declared roots (a test run, a Host from another checkout) can
 * recreate the directory while earlier, larger clones are still running. That
 * is how a rebuild once produced workspaces/workspaces/<group>. The clone
 * therefore goes to a staging name nothing else knows, and replaces `to` in
 * one rename. The top-level entries are then compared with the source so a
 * rebuild never starts a Host on a misplaced tree.
 */
export function cloneTree(base: string, from: string, to: string): void {
  if (!fs.statSync(from).isDirectory()) throw new Error(`${from} is not a directory`);
  const staging = path.join(path.dirname(to), `.${path.basename(to)}.clone-partial`);
  removeInside(base, staging);
  // cp -c makes an APFS clone: no data is copied until either side changes.
  execFileSync('cp', ['-c', '-R', from, staging]);
  removeInside(base, to);
  try {
    fs.renameSync(staging, to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
    removeInside(base, to);
    fs.renameSync(staging, to);
  }
  assertSameEntries(from, to);
}

export function assertSameEntries(from: string, to: string): void {
  const expected = fs.readdirSync(from).sort();
  const actual = fs.readdirSync(to).sort();
  const missing = expected.filter((name) => !actual.includes(name));
  const extra = actual.filter((name) => !expected.includes(name));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(`${to} does not match ${from}: missing [${missing.join(', ')}], unexpected [${extra.join(', ')}]`);
  }
}

function isBoundRegistry(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return !!db.prepare("SELECT 1 FROM work_metadata WHERE key = 'work-authority'").get();
  } catch {
    return false;
  } finally {
    db.close();
  }
}

/** SQLite's online backup, so a WAL the file still carries is included. */
async function copyDatabase(from: string, to: string): Promise<void> {
  const source = new Database(from, { readonly: true, fileMustExist: true });
  try {
    await source.backup(to);
  } finally {
    source.close();
  }
}

function sameFile(a: string, b: string): boolean {
  return fs.existsSync(b) && fs.readFileSync(a).equals(fs.readFileSync(b));
}

function hasCodexLogin(dir: string): boolean {
  return fs.existsSync(path.join(dir, 'auth.json'));
}

function hostCheckout(config: StorageRootsConfig): string {
  return physicalPath(config.rehearsalCheckout ?? config.codeRoot);
}

function stopRehearsalHost(options: RehearsalCommandOptions, checkout: string): void {
  options.log(`stopping the rehearsal Host started from ${checkout}`);
  try {
    if (!fs.existsSync(path.join(checkout, 'stop.sh'))) throw new Error(`${checkout} has no stop.sh`);
    options.run('bash', ['stop.sh'], checkout);
  } catch (error) {
    if (options.hostProcessRunning(checkout)) throw error;
    options.log('stop.sh failed but no Host process is running; continuing');
  }
}

export function releaseRehearsalCheckout(options: RehearsalCommandOptions): void {
  const current = readStorageRootsConfig(options.home);
  if (!current || current.mode !== 'rehearsal') throw new Error('storage-roots.json does not declare a rehearsal');
  if (!current.rehearsalCheckout) {
    options.log('the rehearsal already runs from the canonical checkout; nothing to release');
    return;
  }
  stopRehearsalHost(options, hostCheckout(current));
  const { configHash: _hash, rehearsalCheckout: _checkout, ...declaration } = current;
  writeStorageRootsConfig(declaration, options.home);
  options.log(`storage-roots.json no longer names ${current.rehearsalCheckout}; the Host is stopped`);
}

function requireCompletedBackup(backup: string): string {
  const backups = path.dirname(path.dirname(backup));
  if (fs.existsSync(path.join(backups, '.run', 'lock'))) {
    throw new Error('a backup pull is running; retry when it finishes');
  }
  if (fs.existsSync(path.join(backups, '.run', 'pull-incomplete'))) {
    throw new Error('the last backup pull did not complete; rerun the backup pull before rehearsing');
  }
  if (!fs.existsSync(path.join(backup, 'state', 'v2.db'))) {
    throw new Error(`no backup at ${backup}; run the backup pull first`);
  }
  const lastPull = path.join(backups, '.run', 'last-success');
  const receipts = path.join(backups, 'receipts');
  const newestReceipt = fs.existsSync(receipts)
    ? fs
        .readdirSync(receipts)
        .filter((name) => name.endsWith('.json'))
        .sort()
        .at(-1)
    : undefined;
  if (!fs.existsSync(lastPull) || !newestReceipt) {
    throw new Error('no completed backup receipt; run the backup pull before rehearsing');
  }
  let receipt: { ok?: unknown; finishedAt?: unknown };
  try {
    receipt = JSON.parse(fs.readFileSync(path.join(receipts, newestReceipt), 'utf8')) as typeof receipt;
  } catch (error) {
    throw new Error(`unreadable backup receipt ${newestReceipt}; rerun the backup pull`, { cause: error });
  }
  const pulledAt = fs.readFileSync(lastPull, 'utf8').trim();
  if (!receipt || receipt.ok !== true || receipt.finishedAt !== pulledAt) {
    throw new Error(`latest backup receipt ${newestReceipt} does not match a completed pull; rerun the backup pull`);
  }
  return pulledAt;
}

function backupEntryExists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function rebuildRehearsal(options: RehearsalRebuildOptions): Promise<void> {
  const { home, log } = options;
  // Real paths throughout: the same checkout is reachable through a symlink
  // (/var is /private/var on macOS), and the recorded checkout, the stop.sh
  // lookup and the Host's own entry-point checks must all agree.
  const codeRoot = physicalPath(options.codeRoot);
  const step = (name: string) => options.afterStep?.(name);
  const current = readStorageRootsConfig(home);
  if (!current) throw new Error(`${storageRootsPath(home)} is missing; this Mac has no installation`);
  const currentBackups = path.join(home, 'Backups', 'pinejay-oracle');
  const legacyBackups = path.join(home, 'Backups', 'nanoclaw-oracle');
  if (!process.env.NANOCLAW_BACKUP_DIR && backupEntryExists(currentBackups) && backupEntryExists(legacyBackups)) {
    throw new Error('Both Pinejay and NanoClaw backup directories exist; finish the backup cutover first');
  }
  const backups =
    process.env.NANOCLAW_BACKUP_DIR || (backupEntryExists(legacyBackups) ? legacyBackups : currentBackups);
  const backup = path.join(backups, 'current', 'nanoclaw');
  const base =
    current.mode === 'rehearsal' ? rehearsalBasePath(current, home) : path.join(home, REHEARSAL_HOME_DIRNAME);
  const roots = {
    configRoot: path.join(base, 'config'),
    stateRoot: path.join(base, 'state'),
    workspaceRoot: path.join(base, 'workspaces'),
    cacheRoot: path.join(base, 'cache'),
  };
  rehearsalBasePath(roots, home);
  const remove = (target: string) => removeInside(base, target);
  // Opening a WAL database, even read-only, leaves -wal and -shm beside it.
  const removeDatabase = (file: string) => {
    for (const suffix of ['', '-wal', '-shm']) remove(`${file}${suffix}`);
  };

  if (!options.offline) {
    log('pulling the latest backup from Oracle');
    options.run('bash', [path.join(codeRoot, 'scripts', 'oracle-backup', 'pull-to-mac.sh')], codeRoot);
  }
  const pulledAt = requireCompletedBackup(backup);
  log(`backup pulled at ${pulledAt}`);

  const canonical = path.resolve(current.codeRoot);
  const otherCheckout = physicalPath(canonical) !== codeRoot;
  if (otherCheckout && !options.verificationCheckout) {
    throw new Error(
      `storage-roots.json declares codeRoot ${current.codeRoot}, not this checkout ${codeRoot}; ` +
        'pass --verification-checkout to rehearse this checkout',
    );
  }

  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const registry = path.join(current.stateRoot, 'development.sqlite');
  const keptRegistry = path.join(base, 'development.sqlite.keep');
  if (isBoundRegistry(registry)) {
    log(`keeping this Mac's work registry from ${registry}`);
    const partial = `${keptRegistry}.partial`;
    removeDatabase(partial);
    await copyDatabase(registry, partial);
    removeDatabase(keptRegistry);
    fs.renameSync(partial, keptRegistry);
  } else if (isBoundRegistry(keptRegistry)) {
    log(`${registry} is missing or not this Mac's; using ${keptRegistry} left by an unfinished rebuild`);
  } else {
    throw new Error(
      `${registry} is missing or not bound to a remote authority, and there is no bound ${keptRegistry}; ` +
        'refusing to replace the state root',
    );
  }
  step('kept-registry');

  if (current.mode === 'rehearsal') stopRehearsalHost(options, hostCheckout(current));
  step('stopped');

  const codexAuth = path.join(roots.stateRoot, 'codex-auth');
  const keptCodexAuth = path.join(base, 'codex-auth.keep');
  if (hasCodexLogin(codexAuth)) {
    if (fs.existsSync(keptCodexAuth)) {
      const superseded = `${keptCodexAuth}.superseded-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      fs.renameSync(keptCodexAuth, superseded);
      log(`an older kept Codex login was moved to ${superseded}`);
    }
    fs.renameSync(codexAuth, keptCodexAuth);
  } else if (fs.existsSync(keptCodexAuth)) {
    log(`using the rehearsal Codex login in ${keptCodexAuth} left by an unfinished rebuild`);
  }
  step('kept-codex-auth');

  log(`cloning ${backup} into ${base}`);
  const knowledgeBase = path.join(base, 'knowledge-base');
  for (const target of [
    roots.stateRoot,
    roots.workspaceRoot,
    roots.cacheRoot,
    path.join(base, 'config.git'),
    knowledgeBase,
  ]) {
    remove(target);
    step(`removed ${path.basename(target)}`);
  }
  step('removed-old');
  cloneTree(base, path.join(backup, 'state'), roots.stateRoot);
  step('cloned-state');
  cloneTree(base, path.join(backup, 'workspaces'), roots.workspaceRoot);
  step('cloned-workspaces');
  cloneTree(base, path.join(backup, 'config.git'), path.join(base, 'config.git'));
  cloneTree(base, path.join(backup, 'knowledge-base'), knowledgeBase);
  fs.mkdirSync(roots.cacheRoot, { recursive: true });
  step('cloned-all');
  removeDatabase(path.join(roots.stateRoot, 'development.sqlite'));
  for (const name of ['started-containers.json', 'container-creation-receipts', 'host-start-cancelled']) {
    remove(path.join(roots.stateRoot, name));
  }
  const placedRegistry = path.join(roots.stateRoot, 'development.sqlite');
  await copyDatabase(keptRegistry, placedRegistry);
  if (!isBoundRegistry(placedRegistry)) {
    throw new Error(`${placedRegistry} is not bound after copying ${keptRegistry}; the kept registry is left in place`);
  }
  removeDatabase(keptRegistry);
  step('placed-registry');
  if (fs.existsSync(keptCodexAuth)) {
    cloneTree(base, keptCodexAuth, codexAuth);
    const keptLogin = path.join(keptCodexAuth, 'auth.json');
    if (fs.existsSync(keptLogin) && !sameFile(keptLogin, path.join(codexAuth, 'auth.json'))) {
      throw new Error(`${codexAuth} does not match ${keptCodexAuth}; the kept login is left in place`);
    }
    remove(keptCodexAuth);
  } else {
    fs.mkdirSync(codexAuth, { recursive: true, mode: 0o700 });
    log(`no Codex login yet; run: CODEX_HOME=${codexAuth} codex login --device-auth`);
  }
  step('placed-codex-auth');

  log('writing the rehearsal credentials allowlist');
  const macCredentials = path.join(current.configRoot, 'credentials.env');
  fs.mkdirSync(roots.configRoot, { recursive: true, mode: 0o700 });
  const macKeys = fs.existsSync(macCredentials) ? parseEnvContent(fs.readFileSync(macCredentials, 'utf8')) : {};
  const allowed = REHEARSAL_ALLOWED_ENV_KEYS.filter((key) => macKeys[key] !== undefined);
  fs.writeFileSync(
    path.join(roots.configRoot, 'credentials.env'),
    allowed.map((key) => `${key}=${macKeys[key]}`).join('\n') + '\n',
    { mode: 0o600 },
  );
  log(`credentials: ${allowed.join(', ') || '(none)'}`);

  log("rewriting machine-bound installation settings with this Mac's values");
  applyRehearsalMachineSettings({
    dbPath: path.join(roots.stateRoot, 'v2.db'),
    credentials: Object.fromEntries(allowed.map((key) => [key, macKeys[key]])),
    probe:
      options.probeMachineSetting ?? ((key) => (key === 'NANOCLAW_CHROMIUM_PATH' ? probeMacChromium(home) : undefined)),
    log,
  });
  step('machine-settings');

  const beforeRehearsal = path.join(storageConfigDir(home), 'storage-roots.before-rehearsal.json');
  if (current.mode !== 'rehearsal' && !fs.existsSync(beforeRehearsal)) {
    fs.copyFileSync(storageRootsPath(home), beforeRehearsal);
    fs.chmodSync(beforeRehearsal, 0o600);
  }

  const installId = fs.readFileSync(path.join(roots.stateRoot, 'install-id'), 'utf8').trim();
  writeStorageRootsConfig(
    {
      formatVersion: current.formatVersion,
      installId,
      codeRoot: canonical,
      ...roots,
      mode: 'rehearsal',
      ...(otherCheckout ? { rehearsalCheckout: codeRoot } : {}),
    },
    home,
  );
  log(`storage-roots.json now declares the rehearsal; the pre-rehearsal declaration is ${beforeRehearsal}`);
  step('declared');

  if (options.noStart) return;
  log('building');
  options.run('pnpm', ['run', 'build'], codeRoot);
  log(`starting the rehearsal Host from ${codeRoot}`);
  options.run('bash', ['start.sh'], codeRoot);
}
