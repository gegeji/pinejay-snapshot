import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';

import { CONTAINER_RUNTIME_BIN } from '../../core/container/container-runtime.js';
import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { log } from '../../shared/log.js';
import {
  createNonOverlappingPeriodicTask,
  type NonOverlappingPeriodicTask,
} from '../../shared/runtime/non-overlapping-periodic-task.js';

import { nmemServerContainer } from './host-context.js';
import { managedNmemBinPath, nmemBinIsOperatorPinned, resetNmemBinCache } from './nmem-cli.js';

const execFileAsync = promisify(execFile);

const RUNTIME_TIMEOUT_MS = 20_000;

export type NmemCliDriftReason = 'missing' | 'checksum-mismatch';

export type NmemCliRepairStage = 'extract' | 'install';

class NmemCliRepairError extends Error {
  constructor(
    readonly stage: NmemCliRepairStage,
    cause: unknown,
  ) {
    super(errorText(cause));
    this.name = 'NmemCliRepairError';
  }
}

export type NmemCliDriftOutcome =
  | { status: 'skipped'; why: 'operator-pinned' | 'no-container' }
  | { status: 'match'; digest: string }
  | { status: 'repaired'; reason: NmemCliDriftReason; digest: string; previousDigest: string | null }
  | { status: 'failed'; reason: NmemCliDriftReason; stage: NmemCliRepairStage; error: string };

interface Deps {
  runRuntime?: (args: string[]) => Promise<string>;
  binPath?: string;
  container: string;
  inContainerPath: string;
}

export interface NmemCliDriftSettings {
  container: string;
  inContainerPath: string;
  intervalMs: number;
}

/**
 * The server container, the CLI path inside it, and how often the Host
 * re-checks that its own CLI still matches that copy.
 *
 * The deployment owns what the container is called. The Host reads the CLI out
 * of this container because that is the only copy guaranteed to match the
 * server it talks to: nmem publishes the CLI inside its own server image.
 *
 * The interval guards a slow, silent drift, not liveness: the image only
 * changes when an operator upgrades it, so a daily pass is enough. Node stores
 * a timer delay in a signed 32-bit int and wraps anything larger to 1 ms, so an
 * over-large value is clamped to the longest interval a timer can hold
 * (~24.8 days) instead of turning into a hot loop.
 */
export function nmemCliDriftSettings(settings: HostExtensionSettings): NmemCliDriftSettings {
  const TIMER_MAX_MS = 2_147_483_647;
  const raw = settings.get('NMEM_CLI_DRIFT_CHECK_HOURS', { source: 'process' }) || undefined;
  const hours = raw === undefined ? NaN : Number(raw);
  const requested = Number.isFinite(hours) && hours > 0 ? hours * 3_600_000 : 24 * 3_600_000;
  return {
    container: nmemServerContainer(settings),
    inContainerPath: settings.get('NMEM_CLI_IN_CONTAINER_PATH', { source: 'process' }) || '/usr/local/bin/nmem',
    intervalMs: Math.min(requested, TIMER_MAX_MS),
  };
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

async function defaultRunRuntime(args: string[]): Promise<string> {
  // SIGKILL, not the default SIGTERM: a container runtime child that ignores
  // SIGTERM makes `timeout` inert — execFile signals, waits, and the call never
  // settles. Measured on this Node: a SIGTERM-trapping child under a 2s timeout
  // resolved after 40s with the default, and rejected at 2s with SIGKILL.
  //
  // What that costs is the guard itself, not the shutdown. A tick that never
  // settles leaves `tickInFlight` set forever, and the overlap gate in
  // `non-overlapping-periodic-task.ts` then drops every later tick — the guard
  // goes silently dead while still logging as started. Shutdown is bounded
  // elsewhere regardless: the host resource runner caps each stop at 10s and
  // `shutdown()` ends in `process.exit`.
  //
  // This does not cover a child wedged in uninterruptible sleep, where no
  // signal arrives at all; bounding that needs a deadline around the tick
  // rather than the child. Not seen in practice.
  const { stdout } = await execFileAsync(CONTAINER_RUNTIME_BIN, args, {
    timeout: RUNTIME_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  });
  return stdout;
}

function sha256OfFile(file: string): string | null {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

async function containerDigest(
  run: NonNullable<Deps['runRuntime']>,
  container: string,
  inContainerPath: string,
): Promise<string> {
  const stdout = await run(['exec', container, 'sha256sum', inContainerPath]);
  const digest = stdout.trim().split(/\s+/)[0];
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new Error(`unexpected sha256sum output from ${container}: ${stdout.trim().slice(0, 200)}`);
  }
  return digest;
}

async function installFromContainer(
  run: NonNullable<Deps['runRuntime']>,
  container: string,
  inContainerPath: string,
  binPath: string,
): Promise<void> {
  const dir = path.dirname(binPath);
  let staged: string;
  try {
    fs.mkdirSync(dir, { recursive: true });
    staged = path.join(dir, `.nmem.incoming-${process.pid}-${Date.now()}`);
  } catch (err) {
    throw new NmemCliRepairError('install', err);
  }
  try {
    try {
      await run(['cp', `${container}:${inContainerPath}`, staged]);
    } catch (err) {
      throw new NmemCliRepairError('extract', err);
    }
    try {
      fs.chmodSync(staged, 0o755);
      fs.renameSync(staged, binPath);
    } catch (err) {
      throw new NmemCliRepairError('install', err);
    }
  } finally {
    try {
      if (fs.existsSync(staged)) fs.rmSync(staged, { force: true });
    } catch {}
  }
}

export async function checkNmemCliDrift(deps: Deps): Promise<NmemCliDriftOutcome> {
  if (nmemBinIsOperatorPinned()) return { status: 'skipped', why: 'operator-pinned' };

  const run = deps.runRuntime ?? defaultRunRuntime;
  const { container, inContainerPath } = deps;
  const binPath = deps.binPath ?? managedNmemBinPath();

  let wanted: string;
  try {
    wanted = await containerDigest(run, container, inContainerPath);
  } catch (err) {
    log.debug('nmem-cli-drift: no readable nmem container; skipping', {
      container,
      err: errorText(err),
    });
    return { status: 'skipped', why: 'no-container' };
  }

  const current = sha256OfFile(binPath);
  if (current === wanted) return { status: 'match', digest: wanted };

  const reason: NmemCliDriftReason = current === null ? 'missing' : 'checksum-mismatch';
  try {
    await installFromContainer(run, container, inContainerPath, binPath);
  } catch (err) {
    const stage: NmemCliRepairStage = err instanceof NmemCliRepairError ? err.stage : 'install';
    const error = errorText(err);
    log.error('nmem-cli-drift: could not install the nmem CLI from the server image', {
      container,
      binPath,
      reason,
      stage,
      error,
    });
    recordRuntimeEvent({
      severity: 'error',
      summary: `nmem CLI ${reason === 'missing' ? '缺失' : '与容器不一致'}，自动修复失败：${binPath}`,
      detail: { kind: 'nmem.cli-repair-failed', reason, container, binPath, stage, error },
    });
    return { status: 'failed', reason, stage, error };
  }

  const installed = sha256OfFile(binPath);
  if (installed !== wanted) {
    const error = `installed digest ${installed ?? 'unreadable'} does not match container digest ${wanted}`;
    log.error('nmem-cli-drift: installed nmem CLI does not match the container copy', { binPath, error });
    recordRuntimeEvent({
      severity: 'error',
      summary: `nmem CLI 安装后校验不一致：${binPath}`,
      detail: { kind: 'nmem.cli-repair-failed', reason, container, binPath, stage: 'install', error },
    });
    return { status: 'failed', reason, stage: 'install', error };
  }

  resetNmemBinCache();

  let version: string | null = null;
  try {
    const { stdout } = await execFileAsync(binPath, ['--version'], {
      timeout: RUNTIME_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    version = stdout.trim().slice(0, 100) || null;
  } catch {}

  log.info('nmem-cli-drift: reinstalled the nmem CLI from the server image', {
    container,
    binPath,
    reason,
    version,
  });
  recordRuntimeEvent({
    severity: 'info',
    summary: `已从 ${container} 重新安装 nmem 命令行（${reason === 'missing' ? '原先缺失' : '版本不一致'}）`,
    detail: {
      kind: 'nmem.cli-repaired',
      reason,
      container,
      binPath,
      containerDigest: wanted,
      previousDigest: current,
      version,
    },
  });
  return { status: 'repaired', reason, digest: wanted, previousDigest: current };
}

let periodicTask: NonOverlappingPeriodicTask | null = null;
const alreadyStopped = Promise.resolve();

export function startNmemCliDriftGuard(config: NmemCliDriftSettings): void {
  if (periodicTask && !periodicTask.isStopped()) {
    log.info('nmem CLI drift guard already running, skipping double-start');
    return;
  }
  periodicTask = createNonOverlappingPeriodicTask({
    intervalMs: config.intervalMs,
    runImmediately: true,
    unrefTimer: true,
    tick: async () => {
      try {
        await checkNmemCliDrift({ container: config.container, inContainerPath: config.inContainerPath });
      } catch (err) {
        log.warn('nmem-cli-drift: check failed; will retry next tick', { err: errorText(err) });
      }
    },
  });
  periodicTask.start();
  log.info('nmem CLI drift guard started', { intervalMs: config.intervalMs });
}

export async function stopNmemCliDriftGuard(): Promise<void> {
  await (periodicTask?.stop() ?? alreadyStopped);
}
