import fs from 'fs';
import path from 'path';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';

const LOGS_DIR = 'logs';
const STEPS_DIR = path.join(LOGS_DIR, 'setup-steps');
const PROGRESS_LOG = path.join(LOGS_DIR, 'setup.log');

export const progressLogPath = PROGRESS_LOG;
export const stepsDir = STEPS_DIR;

const completedInRun = new Set<string>();

const ENSURE_PINNED_PRIVATE_DIRECTORY = String.raw`
const fs = require('node:fs');
const [name, expectedDirectory] = process.argv.slice(1);
const expected = JSON.parse(expectedDirectory);
const cwd = fs.statSync('.');
if (!cwd.isDirectory() || cwd.dev !== expected.device || cwd.ino !== expected.inode) {
  throw new Error('Setup log parent directory identity changed');
}
let stat;
try {
  stat = fs.lstatSync(name);
} catch (error) {
  if (!error || error.code !== 'ENOENT') throw error;
  fs.mkdirSync(name, { mode: 0o700 });
  stat = fs.lstatSync(name);
}
if (stat.isSymbolicLink() || !stat.isDirectory()) {
  throw new Error('Setup log path must be an ordinary directory');
}
const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
try {
  const opened = fs.fstatSync(fd);
  if (!opened.isDirectory() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
    throw new Error('Setup log directory changed during verification');
  }
  fs.fchmodSync(fd, 0o700);
} finally {
  fs.closeSync(fd);
}
`;

const APPEND_PINNED_PRIVATE_LOG = String.raw`
const crypto = require('node:crypto');
const fs = require('node:fs');
const [target, expectedDirectory, expectedTarget] = process.argv.slice(1);
const directory = JSON.parse(expectedDirectory);
const expected = JSON.parse(expectedTarget);
const cwd = fs.statSync('.');
if (!cwd.isDirectory() || cwd.dev !== directory.device || cwd.ino !== directory.inode) {
  throw new Error('Setup log parent directory identity changed');
}
const flags = expected.existed
  ? fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW
  : fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
const fd = fs.openSync(target, flags, 0o600);
try {
  const opened = fs.fstatSync(fd);
  if (!opened.isFile() || opened.nlink !== 1) throw new Error('Setup log is not an ordinary singleton file');
  if (expected.existed) {
    const readFd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const readStat = fs.fstatSync(readFd);
      const digest = crypto.createHash('sha256').update(fs.readFileSync(readFd)).digest('hex');
      if (
        readStat.dev !== expected.device ||
        readStat.ino !== expected.inode ||
        digest !== expected.sha256 ||
        opened.dev !== expected.device ||
        opened.ino !== expected.inode
      ) {
        throw new Error('Setup log changed before append');
      }
    } finally {
      fs.closeSync(readFd);
    }
  }
  fs.fchmodSync(fd, 0o600);
  fs.writeFileSync(fd, fs.readFileSync(0));
  fs.fsyncSync(fd);
  const visible = fs.lstatSync(target);
  if (
    visible.isSymbolicLink() ||
    !visible.isFile() ||
    visible.nlink !== 1 ||
    visible.dev !== opened.dev ||
    visible.ino !== opened.ino ||
    (visible.mode & 0o777) !== 0o600
  ) {
    throw new Error('Setup log changed during append');
  }
} finally {
  fs.closeSync(fd);
}
`;

const CLEAR_PINNED_PRIVATE_LOGS = String.raw`
const crypto = require('node:crypto');
const fs = require('node:fs');
const [expectedDirectory, rawEntries] = process.argv.slice(1);
const directory = JSON.parse(expectedDirectory);
const entries = JSON.parse(rawEntries);
const cwd = fs.statSync('.');
if (!cwd.isDirectory() || cwd.dev !== directory.device || cwd.ino !== directory.inode) {
  throw new Error('Setup log parent directory identity changed before reset');
}
const fingerprint = (name) => {
  let fd;
  try {
    fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { existed: false };
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Setup log is not an ordinary singleton file: ' + name);
    return {
      existed: true,
      device: stat.dev,
      inode: stat.ino,
      sha256: crypto.createHash('sha256').update(fs.readFileSync(fd)).digest('hex'),
    };
  } finally {
    fs.closeSync(fd);
  }
};
for (const entry of entries) {
  if (entry.name !== require('node:path').basename(entry.name)) throw new Error('Unsafe setup log reset entry');
  if (JSON.stringify(fingerprint(entry.name)) !== JSON.stringify(entry.fingerprint)) {
    throw new Error('Setup log changed before reset: ' + entry.name);
  }
  if (!entry.fingerprint.existed) continue;
  fs.renameSync(entry.name, entry.displaced);
  if (JSON.stringify(fingerprint(entry.displaced)) !== JSON.stringify(entry.fingerprint)) {
    try {
      fs.renameSync(entry.displaced, entry.name);
    } catch {}
    throw new Error('Setup log changed during reset: ' + entry.name);
  }
  fs.unlinkSync(entry.displaced);
  if (fingerprint(entry.name).existed) throw new Error('Setup log was recreated during reset: ' + entry.name);
}
`;

function pinnedDirectoryIdentity(directory: string): { device: number; inode: number } {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    const visible = fs.lstatSync(directory);
    if (
      !opened.isDirectory() ||
      visible.isSymbolicLink() ||
      !visible.isDirectory() ||
      visible.dev !== opened.dev ||
      visible.ino !== opened.ino
    ) {
      throw new Error(`Setup log parent directory changed during verification: ${directory}`);
    }
    return { device: opened.dev, inode: opened.ino };
  } finally {
    fs.closeSync(fd);
  }
}

function ensurePrivateDirectory(target: string): void {
  const root = path.resolve('.');
  const resolved = path.resolve(target);
  const relative = path.relative(root, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Setup log path escapes the project root: ${target}`);
  }
  let current = root;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    const identity = pinnedDirectoryIdentity(current);
    const result = spawnSync(
      process.execPath,
      ['-e', ENSURE_PINNED_PRIVATE_DIRECTORY, segment, JSON.stringify(identity)],
      {
        cwd: current,
        encoding: 'utf8',
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`Setup log directory preparation failed: ${result.stderr.trim() || result.status}`);
    }
    current = path.join(current, segment);
  }
}

function privateLogFingerprint(target: string): Record<string, boolean | number | string> {
  let fd: number;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { existed: false };
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new Error(`Setup log must be an ordinary singleton file: ${target}`);
    }
    return {
      existed: true,
      device: stat.dev,
      inode: stat.ino,
      sha256: createHash('sha256').update(fs.readFileSync(fd)).digest('hex'),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function ensureLogDirectories(includeSteps = false): void {
  ensurePrivateDirectory(LOGS_DIR);
  if (includeSteps) ensurePrivateDirectory(STEPS_DIR);
}

function appendPrivateLog(target: string, value: string): void {
  ensureLogDirectories(path.dirname(target) === STEPS_DIR);
  const resolved = path.resolve(target);
  const directory = path.dirname(resolved);
  const directoryIdentity = pinnedDirectoryIdentity(directory);
  const targetFingerprint = privateLogFingerprint(resolved);
  const result = spawnSync(
    process.execPath,
    [
      '-e',
      APPEND_PINNED_PRIVATE_LOG,
      path.basename(resolved),
      JSON.stringify(directoryIdentity),
      JSON.stringify(targetFingerprint),
    ],
    { cwd: directory, input: value, encoding: 'utf8', stdio: ['pipe', 'ignore', 'pipe'] },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Setup log append failed: ${result.stderr.trim() || result.status}`);
  }
}

function clearPrivateLogFiles(directory: string, names: string[]): void {
  const resolvedDirectory = path.resolve(directory);
  const directoryIdentity = pinnedDirectoryIdentity(resolvedDirectory);
  const nonce = `${process.pid}-${randomBytes(8).toString('hex')}`;
  const entries = [...new Set(names)].sort().map((name, index) => {
    if (name !== path.basename(name)) throw new Error(`Unsafe setup log reset entry: ${name}`);
    return {
      name,
      displaced: `.${name}.reset-${nonce}-${index}`,
      fingerprint: privateLogFingerprint(path.join(resolvedDirectory, name)),
    };
  });
  const result = spawnSync(
    process.execPath,
    ['-e', CLEAR_PINNED_PRIVATE_LOGS, JSON.stringify(directoryIdentity), JSON.stringify(entries)],
    { cwd: resolvedDirectory, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Setup log reset failed: ${result.stderr.trim() || result.status}`);
  }
}

export function completedStepNames(): string[] {
  return [...completedInRun];
}

export function reset(meta: Record<string, string>): void {
  ensureLogDirectories(true);
  clearPrivateLogFiles(STEPS_DIR, fs.readdirSync(STEPS_DIR));
  clearPrivateLogFiles(LOGS_DIR, [path.basename(PROGRESS_LOG)]);
  header(meta);
}

export function header(meta: Record<string, string>): void {
  ensureLogDirectories();
  const ts = new Date().toISOString();
  const lines = [`## ${ts} · setup:auto started`];
  for (const [k, v] of Object.entries(meta)) {
    lines.push(`  ${k}: ${v}`);
  }
  lines.push('');
  appendPrivateLog(PROGRESS_LOG, lines.join('\n') + '\n');
}

export function step(
  name: string,
  status: 'success' | 'skipped' | 'failed' | 'aborted' | 'interactive',
  durationMs: number,
  fields: Record<string, string | number | boolean | undefined>,
  rawRel?: string,
): void {
  ensureLogDirectories();
  const ts = new Date().toISOString();
  const dur = formatDuration(durationMs);
  const lines = [`=== [${ts}] ${name} [${dur}] → ${status} ===`];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || v === '') continue;
    lines.push(`  ${k.toLowerCase()}: ${String(v)}`);
  }
  if (rawRel) lines.push(`  raw: ${rawRel}`);
  lines.push('');
  appendPrivateLog(PROGRESS_LOG, lines.join('\n') + '\n');

  if (status === 'success' || status === 'skipped') {
    completedInRun.add(name);
  }
}

export function userInput(key: string, value: string): void {
  ensureLogDirectories();
  const ts = new Date().toISOString();
  appendPrivateLog(PROGRESS_LOG, `=== [${ts}] user-input → ${key} ===\n  value: ${value}\n\n`);
}

export function complete(totalMs: number): void {
  const ts = new Date().toISOString();
  appendPrivateLog(PROGRESS_LOG, `## ${ts} · completed (total ${formatDurationTotal(totalMs)})\n`);
}

export function abort(stepName: string, error: string): void {
  const ts = new Date().toISOString();
  appendPrivateLog(PROGRESS_LOG, `## ${ts} · aborted at ${stepName} (${error})\n`);
}

export function stepRawLog(name: string): string {
  ensureLogDirectories(true);
  const existing = fs.readdirSync(STEPS_DIR).filter((n) => /^\d+-.+\.log$/.test(n));
  const nextIdx = existing.length + 1;
  const num = String(nextIdx).padStart(2, '0');
  const safeName = name.replace(/[^a-z0-9-]/gi, '-').toLowerCase();
  return path.join(STEPS_DIR, `${num}-${safeName}.log`);
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function formatDurationTotal(ms: number): string {
  const totalSecs = Math.round(ms / 1000);
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return mins > 0 ? `${mins}m${secs}s` : `${secs}s`;
}
