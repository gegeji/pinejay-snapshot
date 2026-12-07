import { spawn, spawnSync } from 'child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'fs';
import path from 'node:path';

import * as p from '@clack/prompts';
import k from 'kleur';

import * as setupLog from '../logs.js';
import { offerClaudeAssist } from './claude-assist.js';
import { emit as phEmit } from './diagnostics.js';
import { fitToWidth } from './theme.js';

export type Fields = Record<string, string>;
export type Block = { type: string; fields: Fields };

export type StepResult = {
  ok: boolean;
  exitCode: number;
  blocks: Block[];
  transcript: string;
  terminal: Block | null;
};

export type QuietChildResult = {
  ok: boolean;
  exitCode: number;
  transcript: string;
  terminal: Block | null;
  blocks: Block[];
};

export type SpinnerLabels = {
  running: string;
  done: string;
  skipped?: string;
  failed?: string;
};

const RAW_LOG_SECRET_BLOCK_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  WHATSAPP_AUTH_PAIRING_CODE: new Set(['CODE']),
  WHATSAPP_AUTH_QR: new Set(['QR']),
};

const RAW_LOG_SECRET_FIELDS = new Set(Object.values(RAW_LOG_SECRET_BLOCK_FIELDS).flatMap((fields) => [...fields]));

function stripAnsiForStatusRecognition(value: string): string {
  return value.replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, '').replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '');
}

export class RawStatusLogRedactor {
  private readonly lineBuffers = new Map<string, string>();
  private readonly redactedBuffers = new Set<string>();
  private sensitiveFields: ReadonlySet<string> | undefined;

  constructor(private readonly writeRaw: (value: string | Buffer) => void) {}

  write(chunk: string | Buffer, stream = 'default'): void {
    let lineBuffer = (this.lineBuffers.get(stream) ?? '') + chunk.toString();
    let newline: number;
    while ((newline = lineBuffer.indexOf('\n')) >= 0) {
      const line = lineBuffer.slice(0, newline);
      lineBuffer = lineBuffer.slice(newline + 1);
      this.writeLine(line, true, stream);
    }
    this.lineBuffers.set(stream, lineBuffer);
    if (this.sensitiveFields && lineBuffer !== '') this.redactedBuffers.add(stream);
  }

  end(): void {
    for (const [stream, lineBuffer] of this.lineBuffers) {
      if (lineBuffer === '') continue;
      if (this.sensitiveFields || this.redactedBuffers.has(stream)) this.writeRaw('[REDACTED]');
      else this.writeLine(lineBuffer, false, stream);
    }
    this.lineBuffers.clear();
    this.redactedBuffers.clear();
  }

  private flushRedactedFragments(exceptStream: string): void {
    for (const [stream, fragment] of this.lineBuffers) {
      if (stream === exceptStream || fragment === '' || !this.redactedBuffers.has(stream)) continue;
      this.writeRaw('[REDACTED]\n');
      this.lineBuffers.set(stream, '');
      this.redactedBuffers.delete(stream);
    }
  }

  private writeLine(line: string, newline: boolean, stream: string): void {
    const normalized = stripAnsiForStatusRecognition(line);
    const isRealEnd = normalized === '=== END ===' || normalized === '=== END ===\r';

    if (this.sensitiveFields) {
      if (!isRealEnd) {
        this.writeRaw(newline ? '[REDACTED]\n' : '[REDACTED]');
        return;
      }
      this.flushRedactedFragments(stream);
      this.writeRaw(newline ? `${line}\n` : line);
      this.sensitiveFields = undefined;
      this.redactedBuffers.delete(stream);
      return;
    }

    const start = /^=== NANOCLAW SETUP: (\S+) ===/.exec(normalized);
    if (start) this.sensitiveFields = RAW_LOG_SECRET_BLOCK_FIELDS[start[1]];
    let output = line;
    const globalSecret = /(?:^|\s)(CODE|QR)\s*:/.exec(normalized);
    const field = globalSecret?.[1] ?? /^([^:]+):/.exec(normalized)?.[1]?.trim();
    if (field && (RAW_LOG_SECRET_FIELDS.has(field) || this.sensitiveFields?.has(field))) {
      if (globalSecret) {
        const fieldStart = globalSecret.index + globalSecret[0].indexOf(field);
        const prefix = normalized.slice(0, fieldStart);
        output = `${prefix}${field}: [REDACTED]`;
      } else {
        output = `${field}: [REDACTED]`;
      }
    }
    this.writeRaw(newline ? `${output}\n` : output);
  }
}

interface PrivateRawLog {
  write(value: string | Buffer): boolean;
  end(callback: (error?: Error) => void): void;
}

const PINNED_RAW_LOG_WRITER = String.raw`
const crypto = require('node:crypto');
const fs = require('node:fs');
const [target, displaced, expectedDirectory, expectedTarget] = process.argv.slice(1);
const fail = (message) => { throw new Error(message); };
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
    if (!stat.isFile() || stat.nlink !== 1) fail('Raw log target is not an ordinary singleton file');
    const contents = fs.readFileSync(fd);
    return {
      existed: true,
      device: stat.dev,
      inode: stat.ino,
      mode: stat.mode & 0o777,
      sha256: crypto.createHash('sha256').update(contents).digest('hex'),
    };
  } finally {
    fs.closeSync(fd);
  }
};
const directory = JSON.parse(expectedDirectory);
const expected = JSON.parse(expectedTarget);
const cwd = fs.statSync('.');
if (!cwd.isDirectory() || cwd.dev !== directory.device || cwd.ino !== directory.inode) {
  fail('Pinned raw-log directory identity changed');
}
if (JSON.stringify(fingerprint(target)) !== expectedTarget) fail('Raw log changed before open');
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
try {
  if (expected.existed) {
    fs.renameSync(target, displaced);
    displacedTarget = true;
    if (JSON.stringify(fingerprint(displaced)) !== expectedTarget) {
      restoreDisplaced();
      fail('Raw log changed during open');
    }
  }
  const fd = fs.openSync(
    target,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
    0o600,
  );
  const opened = fs.fstatSync(fd);
  if (!opened.isFile() || opened.nlink !== 1) fail('Raw log is not an ordinary singleton file');
  fs.fchmodSync(fd, 0o600);
  if (displacedTarget) {
    fs.unlinkSync(displaced);
    displacedTarget = false;
  }
  process.stdin.on('data', (chunk) => fs.writeSync(fd, chunk));
  process.stdin.on('end', () => {
    fs.fsyncSync(fd);
    const finalStat = fs.lstatSync(target);
    if (
      finalStat.isSymbolicLink() ||
      !finalStat.isFile() ||
      finalStat.nlink !== 1 ||
      finalStat.dev !== opened.dev ||
      finalStat.ino !== opened.ino ||
      (finalStat.mode & 0o777) !== 0o600
    ) {
      fail('Raw log changed while it was being written');
    }
    fs.closeSync(fd);
  });
} finally {
  restoreDisplaced();
}
`;

function rawLogFingerprint(target: string): Record<string, boolean | number | string> {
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
      throw new Error(`Raw setup log must be an ordinary singleton file: ${target}`);
    }
    return {
      existed: true,
      device: stat.dev,
      inode: stat.ino,
      mode: stat.mode & 0o777,
      sha256: createHash('sha256').update(fs.readFileSync(fd)).digest('hex'),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function openPrivateRawLog(rawLogPath: string): PrivateRawLog {
  const requested = path.resolve(rawLogPath);
  const directory = path.dirname(requested);
  const directoryFd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let directoryStat: fs.Stats;
  try {
    directoryStat = fs.fstatSync(directoryFd);
    const visible = fs.lstatSync(directory);
    if (
      !directoryStat.isDirectory() ||
      visible.isSymbolicLink() ||
      !visible.isDirectory() ||
      visible.dev !== directoryStat.dev ||
      visible.ino !== directoryStat.ino
    ) {
      throw new Error(`Raw setup log directory changed during verification: ${directory}`);
    }
    fs.fchmodSync(directoryFd, 0o700);
  } finally {
    fs.closeSync(directoryFd);
  }
  const target = path.join(directory, path.basename(requested));
  const expected = rawLogFingerprint(target);
  const displaced = `.${path.basename(target)}.displaced-${process.pid}-${randomBytes(8).toString('hex')}`;
  const writer = spawn(
    process.execPath,
    [
      '-e',
      PINNED_RAW_LOG_WRITER,
      path.basename(target),
      displaced,
      JSON.stringify({ device: directoryStat.dev, inode: directoryStat.ino }),
      JSON.stringify(expected),
    ],
    { cwd: directory, stdio: ['pipe', 'ignore', 'pipe'] },
  );
  let writerError: Error | undefined;
  let writerStderr = '';
  let writerClosedCode: number | null | undefined;
  let endCallback: ((error?: Error) => void) | undefined;
  const finish = (): void => {
    if (!endCallback || writerClosedCode === undefined) return;
    const callback = endCallback;
    endCallback = undefined;
    if (writerError) callback(writerError);
    else if (writerClosedCode !== 0) {
      callback(new Error(`Raw setup log writer failed: ${writerStderr.trim() || writerClosedCode}`));
    } else callback();
  };
  writer.on('error', (error) => {
    writerError = error;
  });
  writer.stdin.on('error', (error) => {
    writerError = error;
  });
  writer.stderr.on('data', (chunk: Buffer) => {
    writerStderr += chunk.toString('utf8');
  });
  writer.on('close', (code) => {
    writerClosedCode = code;
    finish();
  });
  return {
    write: (value) => writer.stdin.write(value),
    end: (callback) => {
      endCallback = callback;
      if (!writer.stdin.destroyed) writer.stdin.end();
      finish();
    },
  };
}

export class StatusStream {
  private lineBuf = '';
  private current: Block | null = null;
  readonly blocks: Block[] = [];
  transcript = '';

  constructor(private readonly onBlock: (block: Block) => void) {}

  write(chunk: string): void {
    this.transcript += chunk;
    this.lineBuf += chunk;
    let idx: number;
    while ((idx = this.lineBuf.indexOf('\n')) !== -1) {
      const line = this.lineBuf.slice(0, idx);
      this.lineBuf = this.lineBuf.slice(idx + 1);
      this.processLine(line);
    }
  }

  private processLine(line: string): void {
    const start = line.match(/^=== NANOCLAW SETUP: (\S+) ===/);
    if (start) {
      this.current = { type: start[1], fields: {} };
      return;
    }
    if (line.startsWith('=== END ===')) {
      if (this.current) {
        this.blocks.push(this.current);
        this.onBlock(this.current);
        this.current = null;
      }
      return;
    }
    if (!this.current) return;
    const colon = line.indexOf(':');
    if (colon === -1) return;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (key) this.current.fields[key] = value;
  }
}

export function spawnStep(
  stepName: string,
  extra: string[],
  onBlock: (block: Block) => void,
  rawLogPath: string,
): Promise<StepResult> {
  const args = ['exec', 'tsx', 'setup/index.ts', '--step', stepName];
  if (extra.length > 0) args.push('--', ...extra);
  return spawnStatusCommand('pnpm', args, stepName, onBlock, rawLogPath);
}

export function spawnStatusCommand(
  command: string,
  args: string[],
  logName: string,
  onBlock: (block: Block) => void,
  rawLogPath: string,
): Promise<StepResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const stream = new StatusStream(onBlock);
    const raw = openPrivateRawLog(rawLogPath);
    const redactedRaw = new RawStatusLogRedactor((value) => raw.write(value));
    raw.write(`# ${logName} — ${new Date().toISOString()}\n\n`);

    child.stdout.on('data', (chunk: Buffer) => {
      stream.write(chunk.toString('utf-8'));
      redactedRaw.write(chunk, 'stdout');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stream.transcript += chunk.toString('utf-8');
      redactedRaw.write(chunk, 'stderr');
    });

    child.on('close', (code) => {
      redactedRaw.end();
      const terminal = [...stream.blocks].reverse().find((b) => b.fields.STATUS) ?? null;
      const status = terminal?.fields.STATUS;
      const ok = code === 0 && (status === 'success' || status === 'skipped');
      raw.end((rawError) => {
        resolve({
          ok: ok && !rawError,
          exitCode: rawError ? 1 : (code ?? 1),
          blocks: stream.blocks,
          transcript: rawError ? `${stream.transcript}\n${rawError.message}` : stream.transcript,
          terminal,
        });
      });
    });
  });
}

export function spawnQuiet(
  cmd: string,
  args: string[],
  rawLogPath: string,
  envOverride?: NodeJS.ProcessEnv,
): Promise<QuietChildResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: envOverride ? { ...process.env, ...envOverride } : process.env,
    });
    let transcript = '';
    const raw = openPrivateRawLog(rawLogPath);
    const redactedRaw = new RawStatusLogRedactor((value) => raw.write(value));
    raw.write(`# ${[cmd, ...args].join(' ')} — ${new Date().toISOString()}\n\n`);
    const blocks: Block[] = [];
    const stream = new StatusStream((b) => blocks.push(b));
    child.stdout.on('data', (c: Buffer) => {
      const s = c.toString('utf-8');
      transcript += s;
      stream.write(s);
      redactedRaw.write(c, 'stdout');
    });
    child.stderr.on('data', (c: Buffer) => {
      transcript += c.toString('utf-8');
      redactedRaw.write(c, 'stderr');
    });
    child.on('close', (code) => {
      redactedRaw.end();
      const terminal = [...blocks].reverse().find((b) => b.fields.STATUS) ?? null;
      raw.end((rawError) =>
        resolve({
          ok: code === 0 && !rawError,
          exitCode: rawError ? 1 : (code ?? 1),
          transcript: rawError ? `${transcript}\n${rawError.message}` : transcript,
          terminal,
          blocks,
        }),
      );
    });
  });
}

export async function runQuietStep(
  stepName: string,
  labels: SpinnerLabels,
  extra: string[] = [],
): Promise<StepResult & { rawLog: string; durationMs: number }> {
  const rawLog = setupLog.stepRawLog(stepName);
  const start = Date.now();
  phEmit('step_started', { step: stepName });
  const result = await runUnderSpinner(labels, () => spawnStep(stepName, extra, () => {}, rawLog));
  const durationMs = Date.now() - start;
  writeStepEntry(stepName, result, durationMs, rawLog);
  phEmit('step_completed', {
    step: stepName,
    status: outcomeStatus(result),
    duration_ms: durationMs,
  });
  return { ...result, rawLog, durationMs };
}

export async function runQuietChild(
  logName: string,
  cmd: string,
  args: string[],
  labels: SpinnerLabels,
  opts?: {
    extraFields?: Record<string, string | number | boolean>;
    env?: NodeJS.ProcessEnv;
  },
): Promise<QuietChildResult & { rawLog: string; durationMs: number }> {
  const rawLog = setupLog.stepRawLog(logName);
  const start = Date.now();
  phEmit('step_started', { step: logName });
  const result = await runUnderSpinner(labels, () => spawnQuiet(cmd, args, rawLog, opts?.env));
  const durationMs = Date.now() - start;

  const blockFields = summariseTerminalFields(result.terminal);
  const fields = { ...blockFields, ...(opts?.extraFields ?? {}) };
  const rawStatus = result.terminal?.fields.STATUS;
  const status: 'success' | 'skipped' | 'failed' = !result.ok
    ? 'failed'
    : rawStatus === 'skipped'
      ? 'skipped'
      : 'success';
  setupLog.step(logName, status, durationMs, fields, rawLog);
  phEmit('step_completed', { step: logName, status, duration_ms: durationMs });
  return { ...result, rawLog, durationMs };
}

function outcomeStatus(result: StepResult): 'success' | 'skipped' | 'failed' {
  const rawStatus = result.terminal?.fields.STATUS;
  if (!result.ok) return 'failed';
  return rawStatus === 'skipped' ? 'skipped' : 'success';
}

export function writeStepEntry(stepName: string, result: StepResult, durationMs: number, rawLog: string): void {
  const rawStatus = result.terminal?.fields.STATUS;
  const logStatus: 'success' | 'skipped' | 'failed' = !result.ok
    ? 'failed'
    : rawStatus === 'skipped'
      ? 'skipped'
      : 'success';
  const fields = summariseTerminalFields(result.terminal);
  setupLog.step(stepName, logStatus, durationMs, fields, rawLog);
}

export function summariseTerminalFields(block: Block | null): Record<string, string> {
  if (!block) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(block.fields)) {
    if (k === 'STATUS' || k === 'LOG') continue;
    if (v.length > 120) continue;
    out[k] = v;
  }
  return out;
}

async function runUnderSpinner<T extends { ok: boolean; transcript: string; terminal?: Block | null }>(
  labels: SpinnerLabels,
  work: () => Promise<T>,
): Promise<T> {
  const s = p.spinner();
  const start = Date.now();
  s.start(fitToWidth(labels.running, ' (999s)'));
  const tick = setInterval(() => {
    const elapsed = Math.round((Date.now() - start) / 1000);
    const suffix = ` (${elapsed}s)`;
    s.message(`${fitToWidth(labels.running, suffix)}${k.dim(suffix)}`);
  }, 1000);

  const result = await work();

  clearInterval(tick);
  const elapsed = Math.round((Date.now() - start) / 1000);
  const suffix = ` (${elapsed}s)`;
  if (result.ok) {
    const isSkipped = result.terminal?.fields.STATUS === 'skipped';
    const msg = isSkipped && labels.skipped ? labels.skipped : labels.done;
    s.stop(`${fitToWidth(msg, suffix)}${k.dim(suffix)}`);
  } else {
    const failMsg = labels.failed ?? labels.running.replace(/…$/, ' failed');
    stopFailed(s, `${fitToWidth(failMsg, suffix)}${k.dim(suffix)}`);
    dumpTranscriptOnFailure(result.transcript);
  }
  return result;
}

/**
 * Stop a spinner on a failed step.
 *
 * @clack/prompts 1.7 narrowed `spinner().stop()` to `(msg?: string) => void`:
 * its closure is `(e = '') => a(e, 0)`, and 0 is the *success* status code, so
 * the second argument every call site was passing (`s.stop(msg, 1)`) was
 * silently discarded and every failure rendered with the green success symbol.
 * Marking the message is the only way to distinguish a failure through the
 * public API, so route failed stops through here rather than calling `stop`
 * directly — that keeps the marker consistent and stops the discarded-argument
 * pattern from reappearing.
 */
export function stopFailed(s: { stop: (msg?: string) => void }, msg: string): void {
  s.stop(`${k.red('✖')} ${msg}`);
}

export function dumpTranscriptOnFailure(transcript: string): void {
  const lines = transcript.split('\n').filter((l) => {
    if (l.startsWith('=== NANOCLAW SETUP:')) return false;
    if (l.startsWith('=== END ===')) return false;
    return true;
  });
  const tail = lines.slice(-40).join('\n').trimEnd();
  if (tail) {
    console.log();
    console.log(k.dim(tail));
    console.log();
  }
}

export async function fail(stepName: string, msg: string, hint?: string, rawLogPath?: string): Promise<never> {
  setupLog.abort(stepName, msg);
  phEmit('setup_aborted', { step: stepName, reason: msg });
  p.log.error(msg);
  if (hint) p.log.message(k.dim(hint));
  p.log.message(k.dim('Logs: logs/setup.log · Raw: logs/setup-steps/'));

  const ranFix = await offerClaudeAssist({ stepName, msg, hint, rawLogPath });

  if (ranFix) {
    const retry = ensureAnswer(
      await p.confirm({
        message: `Fix applied. Retry the ${stepName} step?`,
        initialValue: true,
      }),
    );
    if (retry) {
      const existingSkip = (process.env.NANOCLAW_SKIP ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const skipList = [...new Set([...existingSkip, ...setupLog.completedStepNames()])].join(',');
      p.log.step(`Retrying from ${stepName}…`);
      const result = spawnSync('pnpm', ['--silent', 'run', 'setup:auto'], {
        stdio: 'inherit',
        env: { ...process.env, NANOCLAW_SKIP: skipList },
      });
      process.exit(result.status ?? 0);
    }
  }

  p.cancel('Setup aborted.');
  process.exit(1);
}

export function ensureAnswer<T>(value: T | symbol): T {
  if (p.isCancel(value)) {
    p.cancel('Setup cancelled.');
    process.exit(0);
  }
  return value as T;
}
