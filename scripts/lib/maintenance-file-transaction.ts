import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

interface SnapshotEntry {
  path: string;
  existed: boolean;
  mode: number | null;
  sha256: string | null;
}

interface SnapshotManifest {
  version: 1;
  operation: string;
  createdAt: string;
  files: SnapshotEntry[];
}

interface FileFingerprint {
  existed: boolean;
  mode: number | null;
  sha256: string | null;
  device: number | null;
  inode: number | null;
}

interface FileState {
  fingerprint: FileFingerprint;
  contents: Buffer | null;
}

const PINNED_DIRECTORY_FILE_MUTATION = String.raw`
const crypto = require('node:crypto');
const fs = require('node:fs');
const [action, target, temporary, displaced, rawMode, expectedDirectory, expectedTarget] = process.argv.slice(1);
const fail = (message) => { throw new Error(message); };
const singleton = (stat, label) => {
  if (!stat.isFile() || stat.nlink !== 1) fail(label + ' is not an ordinary singleton file');
};
const fingerprint = (name) => {
  let fd;
  try {
    fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { existed: false, mode: null, sha256: null, device: null, inode: null };
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    singleton(stat, name);
    const contents = fs.readFileSync(fd);
    return {
      existed: true,
      mode: stat.mode & 0o777,
      sha256: crypto.createHash('sha256').update(contents).digest('hex'),
      device: stat.dev,
      inode: stat.ino,
    };
  } finally {
    fs.closeSync(fd);
  }
};
const expected = JSON.parse(expectedTarget);
const directory = JSON.parse(expectedDirectory);
const cwd = fs.statSync('.');
if (!cwd.isDirectory() || cwd.dev !== directory.device || cwd.ino !== directory.inode) {
  fail('Pinned maintenance directory identity changed');
}
if (JSON.stringify(fingerprint(target)) !== expectedTarget) {
  fail('Maintenance target changed before pinned mutation');
}
let displacedTarget = false;
const restoreDisplaced = () => {
  if (!displacedTarget) return;
  try {
    fs.lstatSync(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      fs.renameSync(displaced, target);
      displacedTarget = false;
      return;
    }
    throw error;
  }
};
const displaceExpectedTarget = () => {
  if (!expected.existed) return;
  fs.renameSync(target, displaced);
  displacedTarget = true;
  if (JSON.stringify(fingerprint(displaced)) !== expectedTarget) {
    restoreDisplaced();
    fail('Maintenance target changed during pinned mutation');
  }
};
if (action === 'remove') {
  displaceExpectedTarget();
  if (displacedTarget) {
    fs.unlinkSync(displaced);
    displacedTarget = false;
  }
  if (fingerprint(target).existed) fail('Maintenance target was recreated during removal');
} else {
  const contents = fs.readFileSync(0);
  const mode = Number(rawMode);
  let temporaryExists = false;
  try {
    const fd = fs.openSync(
      temporary,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      mode,
    );
    temporaryExists = true;
    try {
      singleton(fs.fstatSync(fd), temporary);
      fs.fchmodSync(fd, mode);
      fs.writeFileSync(fd, contents);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (JSON.stringify(fingerprint(target)) !== expectedTarget) {
      fail('Maintenance target changed before replacement commit');
    }
    displaceExpectedTarget();
    fs.linkSync(temporary, target);
    fs.unlinkSync(temporary);
    temporaryExists = false;
    const written = fingerprint(target);
    const digest = crypto.createHash('sha256').update(contents).digest('hex');
    if (!written.existed || written.mode !== mode || written.sha256 !== digest) {
      fail('Maintenance target verification failed after pinned mutation');
    }
    if (displacedTarget) {
      fs.unlinkSync(displaced);
      displacedTarget = false;
    }
  } finally {
    if (temporaryExists) {
      try { fs.unlinkSync(temporary); } catch (error) { if (!error || error.code !== 'ENOENT') throw error; }
    }
    restoreDisplaced();
  }
}
`;

function hash(contents: Buffer): string {
  return createHash('sha256').update(contents).digest('hex');
}

function safeRelativePath(value: string): string {
  const normalized = value.split(path.sep).join('/');
  if (!normalized || path.posix.isAbsolute(normalized) || normalized.split('/').includes('..')) {
    throw new Error(`Unsafe maintenance path: ${value}`);
  }
  return normalized;
}

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function assertOrdinaryDirectory(target: string): void {
  const stat = lstatOrNull(target);
  if (!stat) {
    fs.mkdirSync(target, { mode: 0o700 });
    return;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing non-directory or symbolic-link maintenance path: ${target}`);
  }
}

function assertSingletonFile(stat: fs.Stats, target: string): void {
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Refusing non-file or symbolic-link maintenance target: ${target}`);
  }
  if (stat.nlink !== 1) throw new Error(`Refusing hard-linked maintenance target: ${target}`);
}

function openSingletonFile(target: string, flags: number): number {
  const fd = fs.openSync(target, flags | fs.constants.O_NOFOLLOW);
  try {
    assertSingletonFile(fs.fstatSync(fd), target);
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function readSingletonFile(target: string): { contents: Buffer; stat: fs.Stats } {
  const fd = openSingletonFile(target, fs.constants.O_RDONLY);
  try {
    return { contents: fs.readFileSync(fd), stat: fs.fstatSync(fd) };
  } finally {
    fs.closeSync(fd);
  }
}

function readFileState(target: string): FileState {
  const pathStat = lstatOrNull(target);
  if (!pathStat) {
    return {
      fingerprint: { existed: false, mode: null, sha256: null, device: null, inode: null },
      contents: null,
    };
  }
  assertSingletonFile(pathStat, target);
  const { contents, stat } = readSingletonFile(target);
  const finalPathStat = lstatOrNull(target);
  if (
    !finalPathStat ||
    finalPathStat.isSymbolicLink() ||
    !finalPathStat.isFile() ||
    finalPathStat.nlink !== 1 ||
    finalPathStat.dev !== stat.dev ||
    finalPathStat.ino !== stat.ino
  ) {
    throw new Error(`Maintenance target changed while it was being inspected: ${target}`);
  }
  return {
    fingerprint: {
      existed: true,
      mode: stat.mode & 0o777,
      sha256: hash(contents),
      device: stat.dev,
      inode: stat.ino,
    },
    contents,
  };
}

function sameFingerprint(left: FileFingerprint, right: FileFingerprint): boolean {
  return (
    left.existed === right.existed &&
    left.mode === right.mode &&
    left.sha256 === right.sha256 &&
    left.device === right.device &&
    left.inode === right.inode
  );
}

function pinnedDirectoryIdentity(directory: string): { device: number; inode: number } {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isDirectory()) throw new Error(`Maintenance parent is not a directory: ${directory}`);
    const visible = fs.lstatSync(directory);
    if (
      visible.isSymbolicLink() ||
      !visible.isDirectory() ||
      visible.dev !== opened.dev ||
      visible.ino !== opened.ino
    ) {
      throw new Error(`Maintenance parent changed while it was being pinned: ${directory}`);
    }
    return { device: opened.dev, inode: opened.ino };
  } finally {
    fs.closeSync(fd);
  }
}

function runPinnedFileMutation(
  target: string,
  expected: FileFingerprint,
  contents: string | Buffer | null,
  mode: number,
): void {
  const parent = path.dirname(target);
  const directory = pinnedDirectoryIdentity(parent);
  const nonce = `${process.pid}-${randomBytes(8).toString('hex')}`;
  const temporary = `.${path.basename(target)}.maintenance-${nonce}`;
  const displaced = `.${path.basename(target)}.displaced-${nonce}`;
  const result = spawnSync(
    process.execPath,
    [
      '-e',
      PINNED_DIRECTORY_FILE_MUTATION,
      contents === null ? 'remove' : 'write',
      path.basename(target),
      temporary,
      displaced,
      String(mode),
      JSON.stringify(directory),
      JSON.stringify(expected),
    ],
    {
      cwd: parent,
      input: contents ?? undefined,
      encoding: 'utf8',
      stdio: ['pipe', 'ignore', 'pipe'],
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Pinned maintenance file mutation failed: ${result.stderr.trim() || `exit ${result.status}`}`);
  }
}

function writeNewSingletonFile(target: string, contents: string | Buffer, mode: number): void {
  runPinnedFileMutation(
    target,
    { existed: false, mode: null, sha256: null, device: null, inode: null },
    contents,
    mode,
  );
}

function assertOrdinaryParents(root: string, target: string, assertAuthority: () => void): void {
  const relative = path.relative(root, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Maintenance target escapes project root: ${target}`);
  }
  let current = root;
  for (const segment of relative.split(path.sep).slice(0, -1)) {
    current = path.join(current, segment);
    assertAuthority();
    const stat = lstatOrNull(current);
    if (!stat) {
      fs.mkdirSync(current, { mode: 0o700 });
      assertAuthority();
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Refusing symbolic-link or non-directory parent: ${current}`);
    }
  }
}

export class MaintenanceFileTransaction {
  readonly backupRoot: string;
  private readonly root: string;
  private readonly entries: SnapshotEntry[];
  private readonly assertAuthority: () => void;
  private readonly lastKnown = new Map<string, FileFingerprint>();
  private completed = false;

  constructor(
    projectRoot: string,
    operation: string,
    relativePaths: string[],
    now = new Date(),
    assertAuthority: () => void = () => undefined,
  ) {
    this.assertAuthority = assertAuthority;
    this.assertAuthority();
    this.root = fs.realpathSync(path.resolve(projectRoot));
    const paths = [...new Set(relativePaths.map(safeRelativePath))].sort();
    const dataRoot = path.join(this.root, 'data');
    const backupsRoot = path.join(dataRoot, 'maintenance-backups');
    const operationRoot = path.join(backupsRoot, operation);
    this.guarded(() => assertOrdinaryDirectory(dataRoot));
    this.guarded(() => assertOrdinaryDirectory(backupsRoot));
    this.guarded(() => assertOrdinaryDirectory(operationRoot));
    this.guarded(() => fs.chmodSync(backupsRoot, 0o700));
    this.guarded(() => fs.chmodSync(operationRoot, 0o700));

    const stamp = now
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d{3}Z$/, 'Z');
    this.backupRoot = path.join(operationRoot, `${stamp}-${process.pid}`);
    if (lstatOrNull(this.backupRoot)) throw new Error(`Backup target already exists: ${this.backupRoot}`);
    this.guarded(() => fs.mkdirSync(this.backupRoot, { mode: 0o700 }));

    this.entries = paths.map((relativePath) => {
      const target = path.join(this.root, relativePath);
      this.assertAuthority();
      assertOrdinaryParents(this.root, target, this.assertAuthority);
      const state = readFileState(target);
      this.assertAuthority();
      this.lastKnown.set(relativePath, state.fingerprint);
      if (!state.fingerprint.existed) return { path: relativePath, existed: false, mode: null, sha256: null };
      const contents = state.contents!;
      const backup = path.join(this.backupRoot, 'files', relativePath);
      assertOrdinaryParents(this.backupRoot, backup, this.assertAuthority);
      this.guarded(() => writeNewSingletonFile(backup, contents, 0o600));
      return {
        path: relativePath,
        existed: true,
        mode: state.fingerprint.mode,
        sha256: state.fingerprint.sha256,
      };
    });

    this.writeManifest(operation, now);
  }

  private guarded<T>(operation: () => T): T {
    this.assertAuthority();
    try {
      return operation();
    } finally {
      this.assertAuthority();
    }
  }

  private writeManifest(operation: string, now: Date): void {
    const manifest: SnapshotManifest = {
      version: 1,
      operation,
      createdAt: now.toISOString(),
      files: this.entries,
    };
    this.guarded(() =>
      writeNewSingletonFile(
        path.join(this.backupRoot, 'manifest.json'),
        `${JSON.stringify(manifest, null, 2)}\n`,
        0o600,
      ),
    );
  }

  private target(relativePath: string): string {
    const safe = safeRelativePath(relativePath);
    if (!this.entries.some((entry) => entry.path === safe)) {
      throw new Error(`Maintenance target was not snapshotted: ${safe}`);
    }
    return path.join(this.root, safe);
  }

  private assertLastKnown(relativePath: string, target: string): FileState {
    const expected = this.lastKnown.get(relativePath);
    if (!expected) throw new Error(`Maintenance target has no last-known fingerprint: ${relativePath}`);
    this.assertAuthority();
    const current = readFileState(target);
    this.assertAuthority();
    if (!sameFingerprint(current.fingerprint, expected)) {
      throw new Error(`Maintenance target changed outside this transaction: ${relativePath}`);
    }
    return current;
  }

  verify(relativePath: string): void {
    const safe = safeRelativePath(relativePath);
    const target = this.target(safe);
    this.assertAuthority();
    assertOrdinaryParents(this.root, target, this.assertAuthority);
    this.assertLastKnown(safe, target);
  }

  write(relativePath: string, contents: string | Buffer, mode?: number): void {
    const safe = safeRelativePath(relativePath);
    const target = this.target(safe);
    this.assertAuthority();
    assertOrdinaryParents(this.root, target, this.assertAuthority);
    const current = this.assertLastKnown(safe, target);
    const originalMode = this.entries.find((entry) => entry.path === safe)?.mode;
    const targetMode = mode ?? originalMode ?? 0o600;
    this.guarded(() => runPinnedFileMutation(target, current.fingerprint, contents, targetMode));
    const written = readFileState(target);
    if (written.fingerprint.mode !== targetMode || written.fingerprint.sha256 !== hash(Buffer.from(contents))) {
      throw new Error(`Maintenance target verification failed: ${target}`);
    }
    this.lastKnown.set(safe, written.fingerprint);
  }

  remove(relativePath: string): void {
    const safe = safeRelativePath(relativePath);
    const target = this.target(safe);
    this.assertAuthority();
    assertOrdinaryParents(this.root, target, this.assertAuthority);
    const current = this.assertLastKnown(safe, target);
    if (!current.fingerprint.existed) return;
    this.guarded(() => runPinnedFileMutation(target, current.fingerprint, null, 0o600));
    if (lstatOrNull(target)) throw new Error(`Maintenance target still exists after removal: ${target}`);
    this.lastKnown.set(safe, { existed: false, mode: null, sha256: null, device: null, inode: null });
  }

  restore(): void {
    if (this.completed) throw new Error('Cannot restore a completed maintenance transaction');
    for (const entry of this.entries) {
      const target = path.join(this.root, entry.path);
      this.assertAuthority();
      assertOrdinaryParents(this.root, target, this.assertAuthority);
      const current = this.assertLastKnown(entry.path, target);
      if (!entry.existed) {
        if (!current.fingerprint.existed) continue;
        this.remove(entry.path);
        continue;
      }
      const backup = path.join(this.backupRoot, 'files', entry.path);
      const contents = readSingletonFile(backup).contents;
      if (hash(contents) !== entry.sha256) throw new Error(`Backup hash mismatch: ${entry.path}`);
      this.write(entry.path, contents, entry.mode ?? 0o600);
    }
  }

  complete(): void {
    MaintenanceFileTransaction.completeAll([this]);
  }

  static completeAll(transactions: readonly MaintenanceFileTransaction[]): void {
    const unique = [...new Set(transactions)];
    for (const transaction of unique) transaction.assertCompletable();
    for (const transaction of unique) transaction.completed = true;
  }

  private assertCompletable(): void {
    for (const entry of this.entries) {
      const target = path.join(this.root, entry.path);
      assertOrdinaryParents(this.root, target, this.assertAuthority);
      this.assertLastKnown(entry.path, target);
    }
  }
}

function parseEnvAssignment(line: string): { key: string; value: string } | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  const separator = trimmed.indexOf('=');
  if (separator < 0) return null;
  const key = trimmed.slice(0, separator).trim();
  let value = trimmed.slice(separator + 1).trim();
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
  ) {
    value = value.slice(1, -1);
  }
  return { key, value };
}

export function parseEnvFileValues(source: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of source.split(/\r?\n/)) {
    const assignment = parseEnvAssignment(line);
    if (assignment?.value) result[assignment.key] = assignment.value;
  }
  return result;
}

export function envFileContainsAnyKey(source: string, keys: readonly string[]): boolean {
  const expected = new Set(keys);
  return source.split(/\r?\n/).some((line) => {
    const assignment = parseEnvAssignment(line);
    return assignment !== null && expected.has(assignment.key);
  });
}

export function setEnvValues(source: string, updates: Record<string, string | null>): string {
  for (const [key, value] of Object.entries(updates)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error(`Unsafe environment key: ${key}`);
    if (value !== null && /[\r\n\0]/.test(value)) throw new Error(`Environment value contains a newline: ${key}`);
  }
  const keys = new Set(Object.keys(updates));
  const lines = source.split(/\r?\n/).filter((line) => {
    const assignment = parseEnvAssignment(line);
    return assignment === null || !keys.has(assignment.key);
  });
  while (lines.at(-1) === '') lines.pop();
  for (const [key, value] of Object.entries(updates)) {
    if (value !== null) lines.push(`${key}=${value}`);
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

export function removeExactImport(source: string, importPath: string): string {
  const expected = `import '${importPath}';`;
  return source
    .split(/(?<=\n)/)
    .filter((line) => line.trim() !== expected)
    .join('');
}

export function appendExactImport(source: string, importPath: string): string {
  const expected = `import '${importPath}';`;
  if (source.split(/\r?\n/).some((line) => line.trim() === expected)) return source;
  const separator = source === '' || source.endsWith('\n') ? '' : '\n';
  return `${source}${separator}${expected}\n`;
}
