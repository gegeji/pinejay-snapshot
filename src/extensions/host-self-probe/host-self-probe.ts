import { execSync } from 'child_process';
import http from 'http';

import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import {
  createNonOverlappingPeriodicTask,
  type NonOverlappingPeriodicTask,
} from '../../shared/runtime/non-overlapping-periodic-task.js';
import { log } from '../../shared/log.js';

const FD_SOFT_LIMIT_WARN = 2048;

function readUlimit(flag: string): number | null {
  try {
    const out = execSync(`ulimit ${flag}`, { encoding: 'utf8', timeout: 2000 }).trim();
    if (out === 'unlimited') return Number.POSITIVE_INFINITY;
    const n = Number(out);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

export function logHostFdLimit(): void {
  const soft = readUlimit('-Sn');
  const hard = readUlimit('-Hn');
  log.info('host fd limit', { soft, hard });
  if (soft !== null && Number.isFinite(soft) && soft < FD_SOFT_LIMIT_WARN) {
    log.warn(
      `host fd soft limit is low (${soft}) — accept-path exhaustion risk under container fan-out; ` +
        `raise via 'ulimit -n' (foreground) or plist SoftResourceLimits (launchd)`,
      { soft, recommended: FD_SOFT_LIMIT_WARN },
    );
  }
}

export type SelfProbeTarget = { name: string; host: string; port: number };

const PROBE_INTERVAL_MS = 60_000;
const PROBE_TIMEOUT_MS = 5_000;
const RE_EMIT_EVERY_MS = 5 * 60_000;
const FAILURE_THRESHOLD = 3;

type FailureState = { consecutive: number; lastEmitMs: number };
const failureState = new Map<string, FailureState>();
const successfulTargets = new Set<string>();
let periodicTask: NonOverlappingPeriodicTask | null = null;
let stopPromise: Promise<void> | null = null;
const alreadyStopped = Promise.resolve();

function probeOnce(target: SelfProbeTarget): Promise<{ ok: boolean; elapsedMs: number; error?: string }> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let settled = false;
    const done = (ok: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      resolve({ ok, elapsedMs: Date.now() - startedAt, error });
    };
    const req = http.get({ host: target.host, port: target.port, path: '/', timeout: PROBE_TIMEOUT_MS }, (res) => {
      res.resume();
      done(true);
    });
    req.on('timeout', () => {
      req.destroy();
      done(false, `timeout after ${PROBE_TIMEOUT_MS}ms`);
    });
    req.on('error', (err) => {
      done(false, err instanceof Error ? err.message : String(err));
    });
  });
}

async function runProbes(targets: SelfProbeTarget[]): Promise<void> {
  const nowMs = Date.now();
  for (const target of targets) {
    let result: { ok: boolean; elapsedMs: number; error?: string };
    try {
      result = await probeOnce(target);
    } catch (err) {
      result = { ok: false, elapsedMs: 0, error: err instanceof Error ? err.message : String(err) };
    }

    const prev = failureState.get(target.name);
    if (result.ok) {
      const firstSuccess = !successfulTargets.has(target.name);
      if (firstSuccess || (prev && prev.consecutive > 0)) {
        log.info('host self-probe recovered', {
          port: target.port,
          portName: target.name,
          afterFailures: prev?.consecutive ?? 0,
        });
        recordRuntimeEvent({
          severity: 'info',
          summary: `Accept path recovered: ${target.name} :${target.port}`,
          detail: {
            kind: 'observability.accept-probe-succeeded',
            portName: target.name,
            port: target.port,
            elapsedMs: result.elapsedMs,
          },
        });
      }
      successfulTargets.add(target.name);
      failureState.delete(target.name);
      continue;
    }

    const consecutive = (prev?.consecutive ?? 0) + 1;
    log.error('host self-probe FAILED — accept path may be wedged', {
      port: target.port,
      portName: target.name,
      consecutive,
      elapsedMs: result.elapsedMs,
      err: result.error,
    });
    const shouldEmit = consecutive >= FAILURE_THRESHOLD && (!prev || nowMs - prev.lastEmitMs > RE_EMIT_EVERY_MS);
    if (shouldEmit) {
      recordRuntimeEvent({
        severity: 'critical',
        summary: `Accept path wedged: ${target.name} :${target.port} (${consecutive}x)`,
        detail: {
          kind: 'observability.accept-probe-failed',
          portName: target.name,
          port: target.port,
          elapsedMs: result.elapsedMs,
          consecutiveFailures: consecutive,
          error: result.error ?? 'unknown',
        },
      });
    }
    failureState.set(target.name, { consecutive, lastEmitMs: shouldEmit ? nowMs : (prev?.lastEmitMs ?? 0) });
  }
}

export function startHostSelfProbe(targets: SelfProbeTarget[]): void {
  if ((periodicTask && !periodicTask.isStopped()) || targets.length === 0) return;
  logHostFdLimit();
  log.info('host self-probe started', { targets: targets.map((t) => `${t.name}:${t.port}`) });
  periodicTask = createNonOverlappingPeriodicTask({
    intervalMs: PROBE_INTERVAL_MS,
    runImmediately: false,
    unrefTimer: true,
    tick: () => runProbes(targets),
  });
  stopPromise = null;
  periodicTask.start();
}

export function stopHostSelfProbe(): Promise<void> {
  if (!periodicTask) {
    failureState.clear();
    successfulTargets.clear();
    return alreadyStopped;
  }
  if (stopPromise) return stopPromise;

  stopPromise = periodicTask.stop().finally(() => {
    failureState.clear();
    successfulTargets.clear();
  });
  return stopPromise;
}

export async function _testOnly_runProbes(targets: SelfProbeTarget[]): Promise<void> {
  await runProbes(targets);
}

export async function _testOnly_probeOnce(target: SelfProbeTarget) {
  return probeOnce(target);
}

export function _testOnly_resetFailureState(): void {
  failureState.clear();
  successfulTargets.clear();
}
