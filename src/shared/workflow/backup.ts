import { acquireHostMaintenanceLease, type HostMaintenanceLease } from '../host-runtime/maintenance-lock.js';
import { installDataDir } from '../storage/install-paths.js';
import {
  pageSnapshotSqliteDatabase,
  recoverInterruptedSqliteReplace,
  removeStaleSqliteSidecars,
  replaceSqliteDatabase,
  snapshotSqliteDatabase,
} from '../storage/sqlite-snapshot.js';
import Database from 'better-sqlite3';
import { execFileSync } from 'child_process';
import fs from 'fs';
import { storageConfigDir, storageCredentialPath } from '../storage/roots-config.js';
import path from 'path';

import { block, pass, warn } from './checks.js';
import { repoRoot } from './git.js';
import type { CommandContext } from './commands.js';
import type { WorkflowResult } from './types.js';

const CENTRAL_DB_FILENAME = 'v2.db';
const CENTRAL_DB_FILENAMES = [CENTRAL_DB_FILENAME, 'development.sqlite'];
export const FEATURE_DATABASES = [
  { name: 'chronicle', relPath: 'chronicle/chronicle.db' },
  { name: 'feed', relPath: 'feed.db' },
  { name: 'wiki', relPath: 'wiki/wiki.db' },
] as const;
export type FeatureDatabaseName = (typeof FEATURE_DATABASES)[number]['name'];
const FEATURE_DATABASE_NAMES: readonly FeatureDatabaseName[] = FEATURE_DATABASES.map((db) => db.name);
const SESSIONS_DIR_NAME = 'v2-sessions';
const BACKUPS_DIR_NAME = 'backups';
const MANIFEST_FILENAME = 'manifest.json';
const ARCHIVE_FORMAT_VERSION = 1;

const CONFIG_FILENAMES = ['mount-allowlist.json', 'sender-allowlist.json'];

const ARCHIVE_ENTRY_PREFIXES = {
  central: 'central/',
  features: 'features/',
  sessions: 'sessions/',
  config: 'config/',
} as const;

export type BackupCategory = 'central-db' | 'feature-db' | 'session-db' | 'config';

const FEATURE_SNAPSHOT_RESERVE_BYTES = 2 * 1024 * 1024 * 1024;

export type FeatureDatabaseState = 'included' | 'absent' | 'not-requested' | 'failed';

export interface FeatureDatabaseRecord {
  name: FeatureDatabaseName;
  relPath: string;
  state: FeatureDatabaseState;
}

export interface ManifestEntry {
  category: BackupCategory;
  arcPath: string;
  relPath: string;
  sizeBytes: number;
}

interface BackupManifest {
  formatVersion: number;
  createdAt: string;
  entries: ManifestEntry[];
  featureDatabases?: FeatureDatabaseRecord[];
  skippedSecrets: string[];
}

export interface BackupRoots {
  dataDir: string;
  configDir: string;
}

function resolveRoot(cwd: string): string {
  try {
    return repoRoot(cwd);
  } catch {
    return cwd;
  }
}

export function resolveBackupRoots(root: string, overrides: Partial<BackupRoots> = {}): BackupRoots {
  let configDir = overrides.configDir;
  if (!configDir) {
    const existing = CONFIG_FILENAMES.map((name) => storageCredentialPath(name))
      .filter((file) => fs.existsSync(file))
      .map((file) => path.dirname(file));
    const directories = [...new Set(existing)];
    if (directories.length > 1)
      throw new Error('Backup access-control lists span old and new configuration directories');
    configDir = directories[0] ?? storageConfigDir();
  }
  return { dataDir: overrides.dataDir ?? installDataDir(root), configDir };
}

function timestampSlug(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

const safeCopyDb = snapshotSqliteDatabase;

function findSessionDbFiles(sessionsRoot: string): string[] {
  if (!fs.existsSync(sessionsRoot)) return [];
  const results: string[] = [];
  const stack = [sessionsRoot];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && (entry.name === 'inbound.db' || entry.name === 'outbound.db')) {
        results.push(full);
      }
    }
  }
  return results.sort();
}

function findConfigFiles(configDir: string): string[] {
  return CONFIG_FILENAMES.map((name) => path.join(configDir, name)).filter((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

export interface BackupOptions {
  outDir?: string;
  dataDir?: string;
  configDir?: string;
  label?: string;
  featureDatabases?: readonly FeatureDatabaseName[];
}

interface StagedBackup {
  stagingDir: string;
  manifest: BackupManifest;
  copyErrors: string[];
}

function availableBytes(dir: string): number {
  const stat = fs.statfsSync(dir);
  return Number(stat.bavail) * Number(stat.bsize);
}

function stageBackup(
  roots: BackupRoots,
  outDir: string,
  featureNames: readonly FeatureDatabaseName[] = FEATURE_DATABASE_NAMES,
): StagedBackup {
  const stagingDir = fs.mkdtempSync(path.join(outDir, '.backup-staging-'));
  const entries: ManifestEntry[] = [];
  const copyErrors: string[] = [];
  const featureDatabases: FeatureDatabaseRecord[] = [];

  for (const filename of CENTRAL_DB_FILENAMES) {
    const centralSrc = path.join(roots.dataDir, filename);
    if (!fs.existsSync(centralSrc)) continue;
    const arcPath = `${ARCHIVE_ENTRY_PREFIXES.central}${filename}`;
    const dest = path.join(stagingDir, 'central', filename);
    const result = safeCopyDb(centralSrc, dest);
    if (result.ok) {
      entries.push({
        category: 'central-db',
        arcPath,
        relPath: filename,
        sizeBytes: fs.statSync(dest).size,
      });
    } else {
      copyErrors.push(`central DB (${centralSrc}): ${result.error}`);
    }
  }

  for (const { name, relPath } of FEATURE_DATABASES) {
    if (!featureNames.includes(name)) {
      featureDatabases.push({ name, relPath, state: 'not-requested' });
      continue;
    }
    const src = path.join(roots.dataDir, relPath);
    let size: number;
    try {
      const stat = fs.statSync(src);
      if (!stat.isFile()) throw new Error('not a regular file');
      size = stat.size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        featureDatabases.push({ name, relPath, state: 'absent' });
      } else {
        featureDatabases.push({ name, relPath, state: 'failed' });
        copyErrors.push(`${name} DB (${src}): ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }
    const pendingArchiveBytes = entries.reduce((total, entry) => total + entry.sizeBytes, 0);
    const needed = 2 * size + pendingArchiveBytes + FEATURE_SNAPSHOT_RESERVE_BYTES;
    const available = availableBytes(stagingDir);
    if (available < needed) {
      featureDatabases.push({ name, relPath, state: 'failed' });
      copyErrors.push(
        `${name} DB (${src}): only ${available} byte(s) free beside the backups, the snapshot needs ${needed}`,
      );
      continue;
    }
    const arcPath = `${ARCHIVE_ENTRY_PREFIXES.features}${relPath}`;
    const dest = path.join(stagingDir, 'features', ...relPath.split('/'));
    const result = pageSnapshotSqliteDatabase(src, dest);
    if (result.ok) {
      entries.push({ category: 'feature-db', arcPath, relPath, sizeBytes: fs.statSync(dest).size });
      featureDatabases.push({ name, relPath, state: 'included' });
    } else {
      featureDatabases.push({ name, relPath, state: 'failed' });
      copyErrors.push(`${name} DB (${src}): ${result.error}`);
    }
  }

  const sessionsRoot = path.join(roots.dataDir, SESSIONS_DIR_NAME);
  for (const src of findSessionDbFiles(sessionsRoot)) {
    const withinSessions = path.relative(sessionsRoot, src).split(path.sep).join('/');
    const relPath = `${SESSIONS_DIR_NAME}/${withinSessions}`;
    const arcPath = `${ARCHIVE_ENTRY_PREFIXES.sessions}${withinSessions}`;
    const dest = path.join(stagingDir, 'sessions', withinSessions);
    const result = safeCopyDb(src, dest);
    if (result.ok) {
      entries.push({ category: 'session-db', arcPath, relPath, sizeBytes: fs.statSync(dest).size });
    } else {
      copyErrors.push(`session DB (${src}): ${result.error}`);
    }
  }

  for (const src of findConfigFiles(roots.configDir)) {
    const relPath = path.basename(src);
    const arcPath = `${ARCHIVE_ENTRY_PREFIXES.config}${relPath}`;
    const dest = path.join(stagingDir, 'config', relPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try {
      fs.copyFileSync(src, dest);
      entries.push({ category: 'config', arcPath, relPath, sizeBytes: fs.statSync(dest).size });
    } catch (err) {
      copyErrors.push(`config file (${src}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const skippedSecrets: string[] = [];
  if (fs.existsSync(path.join(repoRootFromDataDir(roots.dataDir), '.env'))) {
    skippedSecrets.push(
      '.env (plaintext API keys/tokens) — never included; back it up separately (password manager / OneCLI vault).',
    );
  }

  const manifest: BackupManifest = {
    formatVersion: ARCHIVE_FORMAT_VERSION,
    createdAt: new Date().toISOString(),
    entries,
    featureDatabases,
    skippedSecrets,
  };
  fs.writeFileSync(path.join(stagingDir, MANIFEST_FILENAME), `${JSON.stringify(manifest, null, 2)}\n`);

  return { stagingDir, manifest, copyErrors };
}

function repoRootFromDataDir(dataDir: string): string {
  return path.dirname(dataDir);
}

function tarEnv(): NodeJS.ProcessEnv {
  return { ...process.env, COPYFILE_DISABLE: '1' };
}

function createArchive(stagingDir: string, archivePath: string): void {
  execFileSync('tar', ['-czf', archivePath, '-C', stagingDir, '.'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: tarEnv(),
  });
}

export function runBackup(ctx: CommandContext, options: BackupOptions = {}): WorkflowResult {
  const root = resolveRoot(ctx.cwd);
  const roots = resolveBackupRoots(root, { ...options, dataDir: options.dataDir ?? installDataDir(root) });
  const outDir = options.outDir ?? path.join(roots.dataDir, BACKUPS_DIR_NAME);
  fs.mkdirSync(outDir, { recursive: true });

  const staged = stageBackup(roots, outDir, options.featureDatabases);
  try {
    if (staged.manifest.entries.length === 0 && staged.copyErrors.length === 0) {
      return warn(
        'workflow backup found nothing to back up',
        `No central DB, feature DB, session DB, or config file was found under ${roots.dataDir} / ${roots.configDir}.`,
        { dataDir: roots.dataDir, configDir: roots.configDir, empty: true },
      );
    }
    if (staged.manifest.entries.length === 0) {
      return warn(`workflow backup failed: ${staged.copyErrors.length} error(s), nothing archived`, undefined, {
        copyErrors: staged.copyErrors,
        dataDir: roots.dataDir,
        configDir: roots.configDir,
      });
    }

    const labelSuffix = options.label ? `-${options.label}` : '';
    const archivePath = path.join(outDir, `nanoclaw-backup${labelSuffix}-${timestampSlug()}.tar.gz`);
    createArchive(staged.stagingDir, archivePath);

    const details = {
      archivePath,
      entries: staged.manifest.entries,
      featureDatabases: staged.manifest.featureDatabases,
      skippedSecrets: staged.manifest.skippedSecrets,
      copyErrors: staged.copyErrors,
    };
    if (staged.copyErrors.length > 0) {
      return warn(
        `workflow backup completed with ${staged.copyErrors.length} error(s): ${archivePath}`,
        'Inspect copyErrors in details and re-run backup once the underlying files are readable.',
        details,
      );
    }
    return pass(`workflow backup wrote ${staged.manifest.entries.length} file(s) to ${archivePath}`, details);
  } finally {
    fs.rmSync(staged.stagingDir, { recursive: true, force: true });
  }
}

const KNOWN_ARCHIVE_PREFIXES = Object.values(ARCHIVE_ENTRY_PREFIXES);

export function validateArchiveEntryNames(rawNames: string[]): { ok: true } | { ok: false; reason: string } {
  for (const raw of rawNames) {
    if (!raw) continue;
    const name = raw.startsWith('./') ? raw.slice(2) : raw;
    if (name === '' || name === '.') continue;
    if (name.endsWith('/')) continue;
    if (path.isAbsolute(name)) return { ok: false, reason: `archive contains an absolute path: ${raw}` };
    const segments = name.split('/');
    if (segments.some((segment) => segment === '..' || segment === '')) {
      return { ok: false, reason: `archive contains a path traversal segment: ${raw}` };
    }
    if (name === MANIFEST_FILENAME) continue;
    if (!KNOWN_ARCHIVE_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      return { ok: false, reason: `archive contains an unrecognized entry: ${raw}` };
    }
  }
  return { ok: true };
}

function listArchiveEntries(archivePath: string): string[] {
  const output = execFileSync('tar', ['-tzf', archivePath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return output.split('\n').filter(Boolean);
}

function extractArchive(archivePath: string, destDir: string): void {
  execFileSync('tar', ['-xzf', archivePath, '-C', destDir], { stdio: ['ignore', 'ignore', 'pipe'], env: tarEnv() });
}

function isManifestEntry(value: unknown): value is ManifestEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  return (
    (entry.category === 'central-db' ||
      entry.category === 'feature-db' ||
      entry.category === 'session-db' ||
      entry.category === 'config') &&
    typeof entry.arcPath === 'string' &&
    typeof entry.relPath === 'string' &&
    typeof entry.sizeBytes === 'number'
  );
}

function readManifest(stagingDir: string): BackupManifest {
  const manifestPath = path.join(stagingDir, MANIFEST_FILENAME);
  if (!fs.existsSync(manifestPath)) throw new Error('archive is missing manifest.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new Error('archive manifest.json is not valid JSON', { cause: err });
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof (parsed as { formatVersion?: unknown }).formatVersion !== 'number' ||
    !Array.isArray((parsed as { entries?: unknown }).entries) ||
    !(parsed as { entries: unknown[] }).entries.every(isManifestEntry)
  ) {
    throw new Error('archive manifest.json has an unexpected shape');
  }
  const manifest = parsed as BackupManifest;
  if (manifest.formatVersion !== ARCHIVE_FORMAT_VERSION) {
    throw new Error(`unsupported backup format version: ${manifest.formatVersion}`);
  }
  return manifest;
}

function assertRelPathMatchesCategory(category: BackupCategory, relPath: string): void {
  if (category === 'central-db' && !CENTRAL_DB_FILENAMES.includes(relPath)) {
    throw new Error(`manifest relPath does not match the expected central DB filename: ${relPath}`);
  }
  if (category === 'feature-db' && !FEATURE_DATABASES.some((db) => db.relPath === relPath)) {
    throw new Error(`manifest relPath is not a recognized feature DB path: ${relPath}`);
  }
  if (category === 'session-db') {
    const prefix = `${SESSIONS_DIR_NAME}/`;
    const isSessionDbPath =
      relPath.startsWith(prefix) && (relPath.endsWith('/inbound.db') || relPath.endsWith('/outbound.db'));
    if (!isSessionDbPath) {
      throw new Error(`manifest relPath is not a recognized session DB path: ${relPath}`);
    }
  }
  if (category === 'config' && !CONFIG_FILENAMES.includes(relPath)) {
    throw new Error(`manifest relPath is not an allowlisted config file: ${relPath}`);
  }
}

export function resolveRestoreDestination(category: BackupCategory, relPath: string, roots: BackupRoots): string {
  const targetRoot = category === 'config' ? roots.configDir : roots.dataDir;
  if (!relPath || path.isAbsolute(relPath)) {
    throw new Error(`unsafe manifest relPath: ${relPath}`);
  }
  const rootResolved = path.resolve(targetRoot);
  const dest = path.resolve(rootResolved, relPath);
  if (dest !== rootResolved && !dest.startsWith(rootResolved + path.sep)) {
    throw new Error(`manifest relPath escapes target root: ${relPath}`);
  }
  assertRelPathMatchesCategory(category, relPath);
  return dest;
}

function assertNoSymlinkInDestPathTree(root: string, destPath: string): void {
  const rootResolved = path.resolve(root);
  const relFromRoot = path.relative(rootResolved, destPath);
  let current = rootResolved;
  for (const segment of relFromRoot.split(path.sep)) {
    if (!segment) continue;
    current = path.join(current, segment);
    let segmentStat: fs.Stats;
    try {
      segmentStat = fs.lstatSync(current);
    } catch {
      continue;
    }
    if (segmentStat.isSymbolicLink()) {
      throw new Error(`refusing to restore through a symlink at ${current}`);
    }
  }
}

function resolveStagedPath(stagingDir: string, arcPath: string): string {
  if (!arcPath || path.isAbsolute(arcPath)) {
    throw new Error(`unsafe manifest arcPath: ${arcPath}`);
  }
  const rootResolved = path.resolve(stagingDir);
  const staged = path.resolve(rootResolved, arcPath);
  if (staged !== rootResolved && !staged.startsWith(rootResolved + path.sep)) {
    throw new Error(`manifest arcPath escapes staging root: ${arcPath}`);
  }
  if (!fs.existsSync(staged)) throw new Error(`archive is missing declared entry: ${arcPath}`);
  return staged;
}

interface RestorePlanEntry {
  category: BackupCategory;
  arcPath: string;
  relPath: string;
  stagedPath: string;
  destPath: string;
  destRoot: string;
}

function featureNameForRelPath(relPath: string): FeatureDatabaseName {
  const match = FEATURE_DATABASES.find((db) => db.relPath === relPath);
  if (!match) throw new Error(`manifest relPath is not a recognized feature DB path: ${relPath}`);
  return match.name;
}

function buildRestorePlan(manifest: BackupManifest, stagingDir: string, roots: BackupRoots): RestorePlanEntry[] {
  return manifest.entries.map((entry) => ({
    category: entry.category,
    arcPath: entry.arcPath,
    relPath: entry.relPath,
    stagedPath: resolveStagedPath(stagingDir, entry.arcPath),
    destPath: resolveRestoreDestination(entry.category, entry.relPath, roots),
    destRoot: entry.category === 'config' ? roots.configDir : roots.dataDir,
  }));
}

export type StoppedHostHold = { ok: true; lease: HostMaintenanceLease } | { ok: false; reason: string };

export function holdStoppedHost(root: string, dataDir: string): StoppedHostHold {
  if (path.resolve(installDataDir(root)) !== path.resolve(dataDir)) {
    return {
      ok: false,
      reason: `${dataDir} is not the state directory of ${root}, so the Host lock that guards it cannot be checked`,
    };
  }
  try {
    return { ok: true, lease: acquireHostMaintenanceLease(root) };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

const STOP_HOST_FIRST =
  'Stop the Host first: from the configured codeRoot run `bash stop.sh`, retry the restore, then `bash start.sh`.';

export interface RestoreOptions {
  yes?: boolean;
  dataDir?: string;
  configDir?: string;
  outDir?: string;
  includeDatabases?: readonly string[];
}

export function isFeatureDatabaseName(value: string): value is FeatureDatabaseName {
  return (FEATURE_DATABASE_NAMES as readonly string[]).includes(value);
}

export function runRestore(ctx: CommandContext, archivePath: string, options: RestoreOptions = {}): WorkflowResult {
  const root = resolveRoot(ctx.cwd);
  const roots = resolveBackupRoots(root, { ...options, dataDir: options.dataDir ?? installDataDir(root) });
  const outDir = options.outDir ?? path.join(roots.dataDir, BACKUPS_DIR_NAME);
  fs.mkdirSync(outDir, { recursive: true });

  const requested = [...new Set(options.includeDatabases ?? [])];
  const unknown = requested.filter((name) => !isFeatureDatabaseName(name));
  if (unknown.length > 0) {
    return block(
      `Unknown database for --include: ${unknown.join(', ')}`,
      `Name one of: ${FEATURE_DATABASE_NAMES.join(', ')}.`,
    );
  }
  const included = requested.filter(isFeatureDatabaseName);

  const resolvedArchive = path.resolve(archivePath);
  let archiveStat: fs.Stats;
  try {
    archiveStat = fs.lstatSync(resolvedArchive);
  } catch {
    return block(`Backup archive not found: ${archivePath}`, 'Check the archive path and try again.');
  }
  if (!archiveStat.isFile()) {
    return block(
      `Backup archive is not a regular file: ${archivePath}`,
      'Point restore at a .tar.gz produced by workflow backup.',
    );
  }

  let listing: string[];
  try {
    listing = listArchiveEntries(resolvedArchive);
  } catch (err) {
    return block(
      `Backup archive could not be read: ${err instanceof Error ? err.message : String(err)}`,
      'Confirm the file is a gzip tar archive produced by workflow backup.',
    );
  }
  const nameCheck = validateArchiveEntryNames(listing);
  if (!nameCheck.ok) {
    return block(
      `Backup archive failed validation: ${nameCheck.reason}`,
      'Re-create the archive with pnpm workflow backup.',
    );
  }

  const stagingDir = fs.mkdtempSync(path.join(outDir, '.restore-staging-'));
  try {
    try {
      extractArchive(resolvedArchive, stagingDir);
    } catch (err) {
      return block(`Backup archive could not be extracted: ${err instanceof Error ? err.message : String(err)}`);
    }

    let manifest: BackupManifest;
    let fullPlan: RestorePlanEntry[];
    try {
      manifest = readManifest(stagingDir);
      fullPlan = buildRestorePlan(manifest, stagingDir, roots);
    } catch (err) {
      return block(`Backup archive failed validation: ${err instanceof Error ? err.message : String(err)}`);
    }

    const archivedFeatures = fullPlan
      .filter((entry) => entry.category === 'feature-db')
      .map((entry) => featureNameForRelPath(entry.relPath));
    const missing = included.filter((name) => !archivedFeatures.includes(name));
    if (missing.length > 0) {
      return block(
        `Backup archive does not contain the requested database(s): ${missing.join(', ')}. No files were changed.`,
        archivedFeatures.length > 0
          ? `This archive contains: ${archivedFeatures.join(', ')}.`
          : 'This archive contains no feature databases.',
      );
    }
    const plan = fullPlan.filter(
      (entry) => entry.category !== 'feature-db' || included.includes(featureNameForRelPath(entry.relPath)),
    );
    const skipped = fullPlan
      .filter((entry) => !plan.includes(entry))
      .map((entry) => ({
        category: entry.category,
        relPath: entry.relPath,
        destPath: entry.destPath,
        reason: `restored only with --include ${featureNameForRelPath(entry.relPath)}`,
      }));

    if (!options.yes) {
      return pass(
        `Restore dry run: ${plan.length} file(s) from ${path.basename(resolvedArchive)} would be restored. ` +
          'No files were changed.',
        {
          dryRun: true,
          archivePath: resolvedArchive,
          entries: plan.map((entry) => ({
            category: entry.category,
            relPath: entry.relPath,
            destPath: entry.destPath,
          })),
          skipped,
          nextAction:
            included.length > 0
              ? 'Stop the Host, then re-run with --yes to apply. A pre-restore snapshot is taken automatically before anything is overwritten.'
              : 'Re-run with --yes to apply. A pre-restore snapshot is taken automatically before anything is overwritten.',
        },
      );
    }

    let hold: StoppedHostHold | null = null;
    if (included.length > 0) {
      hold = holdStoppedHost(root, roots.dataDir);
      if (!hold.ok) {
        return block(
          `Restore refused: the Host may be running, so ${included.join(', ')} cannot be replaced (${hold.reason}). No files were changed.`,
          STOP_HOST_FIRST,
        );
      }
    }
    const lease = hold?.ok ? hold.lease : null;
    let result: WorkflowResult;
    try {
      result = applyRestorePlan(ctx, plan, skipped, { resolvedArchive, roots, outDir, included, lease });
    } catch (err) {
      lease?.release();
      throw err;
    }
    if (lease && !lease.release()) {
      return warn(
        `${result.reason}; the Host lock changed hands during the restore`,
        'Check that no other maintenance job or Host ran meanwhile before starting the Host.',
        result.details,
      );
    }
    return result;
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

interface ApplyRestoreContext {
  resolvedArchive: string;
  roots: BackupRoots;
  outDir: string;
  included: readonly FeatureDatabaseName[];
  lease: HostMaintenanceLease | null;
}

function applyRestorePlan(
  ctx: CommandContext,
  plan: RestorePlanEntry[],
  skipped: Array<{ category: BackupCategory; relPath: string; destPath: string; reason: string }>,
  { resolvedArchive, roots, outDir, included, lease }: ApplyRestoreContext,
): WorkflowResult {
  const recoveryErrors: string[] = [];
  for (const entry of plan) {
    if (entry.category !== 'feature-db') continue;
    try {
      assertNoSymlinkInDestPathTree(entry.destRoot, entry.destPath);
      recoverInterruptedSqliteReplace(entry.destPath);
    } catch (err) {
      recoveryErrors.push(`${entry.arcPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (recoveryErrors.length > 0) {
    return block(
      `Restore aborted: an earlier interrupted restore could not be finished: ${recoveryErrors.join('; ')}`,
      'Resolve the files named above, then retry restore.',
    );
  }

  const snapshot = runBackup(ctx, {
    outDir,
    dataDir: roots.dataDir,
    configDir: roots.configDir,
    label: 'pre-restore',
    featureDatabases: included,
  });
  const emptyTarget = snapshot.severity === 'warning' && snapshot.details?.empty === true;
  if (snapshot.severity !== 'pass' && !emptyTarget) {
    return block(
      `Restore aborted: could not snapshot current state before overwriting: ${snapshot.reason}`,
      'Resolve the backup failure above, then retry restore.',
    );
  }

  const restored: string[] = [];
  const errors: string[] = [];
  for (const entry of plan) {
    try {
      if (fs.lstatSync(entry.stagedPath).isSymbolicLink()) {
        errors.push(`${entry.arcPath}: refusing to restore through a symlink`);
        continue;
      }
      assertNoSymlinkInDestPathTree(entry.destRoot, entry.destPath);
      fs.mkdirSync(path.dirname(entry.destPath), { recursive: true });
      if (entry.category === 'feature-db') {
        lease?.assertOwned();
        const replaced = replaceSqliteDatabase(entry.stagedPath, entry.destPath);
        if (!replaced.ok) throw new Error(replaced.error);
        restored.push(entry.arcPath);
        continue;
      }
      if (entry.category !== 'config') removeStaleSqliteSidecars(entry.destPath);
      fs.copyFileSync(entry.stagedPath, entry.destPath);
      restored.push(entry.arcPath);
    } catch (err) {
      errors.push(`${entry.arcPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const details = {
    archivePath: resolvedArchive,
    restored,
    skipped,
    errors,
    preRestoreSnapshot: snapshot.details?.archivePath ?? null,
    nextAction: restored.some(
      (arcPath) =>
        arcPath.startsWith(ARCHIVE_ENTRY_PREFIXES.central) || arcPath.startsWith(ARCHIVE_ENTRY_PREFIXES.features),
    )
      ? 'A central or feature database was restored — from the configured codeRoot run `bash stop.sh && bash start.sh` before it is used again.'
      : undefined,
  };
  if (errors.length > 0) {
    return warn(`workflow restore completed with ${errors.length} error(s)`, undefined, details);
  }
  return pass(`workflow restore applied ${restored.length} file(s) from ${path.basename(resolvedArchive)}`, details);
}

export function checkCentralDbHealth(dataDir: string): string[] {
  const dbPath = path.join(dataDir, CENTRAL_DB_FILENAME);
  if (!fs.existsSync(dbPath)) return [];
  if (fs.statSync(dbPath).size === 0) {
    return [`central DB is a 0-byte file: ${dbPath} (likely an interrupted write or a stray placeholder)`];
  }
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const hasAgentGroups = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_groups' LIMIT 1`)
      .get();
    if (!hasAgentGroups) {
      return [`central DB at ${dbPath} opened but is missing the expected schema (wrong file, or pre-migration)`];
    }
    return [];
  } catch (err) {
    return [`central DB at ${dbPath} could not be opened: ${err instanceof Error ? err.message : String(err)}`];
  } finally {
    db?.close();
  }
}

export function checkConfigFileHealth(configDir: string): string[] {
  const warnings: string[] = [];
  for (const name of CONFIG_FILENAMES) {
    const filePath = path.join(configDir, name);
    if (!fs.existsSync(filePath)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
      warnings.push(`${filePath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (name === 'mount-allowlist.json' && !Array.isArray((parsed as { allowedRoots?: unknown })?.allowedRoots)) {
      warnings.push(`${filePath} is missing the required "allowedRoots" array`);
    }
  }
  return warnings;
}

export function checkEnvFileHealth(root: string): string[] {
  const envPath = path.join(root, '.env');
  if (!fs.existsSync(envPath)) return [];
  const seen = new Map<string, number>();
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (!key) continue;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const duplicates = [...seen.entries()].filter(([, count]) => count > 1).map(([key]) => key);
  return duplicates.length > 0 ? [`.env has duplicate keys (last one silently wins): ${duplicates.join(', ')}`] : [];
}
