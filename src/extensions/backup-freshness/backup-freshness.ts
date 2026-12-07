import fs from 'fs';
import path from 'path';

import { getRuntimeEvents, recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { log } from '../../shared/log.js';
import {
  createNonOverlappingPeriodicTask,
  type NonOverlappingPeriodicTask,
} from '../../shared/runtime/non-overlapping-periodic-task.js';

export type BackupTarget = 'mac-pull';

const CHECK_INTERVAL_MS = 60 * 60_000;
const MAX_AGE_HOURS = 36;
const REPEAT_WHILE_STALE_MS = 24 * 60 * 60_000;
const MAX_PULL_BYTES = 1_000_000_000;

export const DEFAULT_RECEIPTS: Record<BackupTarget, (dataDir: string) => string> = {
  'mac-pull': (dataDir) => path.join(dataDir, 'backup', 'mac-pull.json'),
};

export type BackupHealth =
  | { status: 'absent' }
  | { status: 'fresh'; lastRunAt: string; ageHours: number }
  | {
      status: 'stale';
      reason: 'failed' | 'overdue' | 'oversized';
      lastRunAt: string | null;
      ageHours: number | null;
      error: string;
    };

export function assessReceipt(raw: string | null, now: Date): BackupHealth {
  if (raw === null) return { status: 'absent' };
  let receipt: { ok?: unknown; finishedAt?: unknown; error?: unknown; failures?: unknown; bytesReceived?: unknown };
  try {
    receipt = JSON.parse(raw) as typeof receipt;
  } catch (err) {
    return {
      status: 'stale',
      reason: 'failed',
      lastRunAt: null,
      ageHours: null,
      error: `unreadable receipt: ${String(err)}`,
    };
  }
  const lastRunAt = typeof receipt.finishedAt === 'string' ? receipt.finishedAt : null;
  const finished = lastRunAt ? Date.parse(lastRunAt) : NaN;
  const ageHours = Number.isFinite(finished) ? Math.round(((now.getTime() - finished) / 3_600_000) * 10) / 10 : null;
  if (receipt.ok !== true) {
    const error =
      typeof receipt.error === 'string' && receipt.error
        ? receipt.error
        : typeof receipt.failures === 'number'
          ? `${receipt.failures} step(s) failed`
          : 'run reported failure';
    return { status: 'stale', reason: 'failed', lastRunAt, ageHours, error };
  }
  if (ageHours === null || ageHours > MAX_AGE_HOURS) {
    return { status: 'stale', reason: 'overdue', lastRunAt, ageHours, error: '' };
  }
  if (typeof receipt.bytesReceived === 'number' && receipt.bytesReceived > MAX_PULL_BYTES) {
    const mb = Math.round(receipt.bytesReceived / 1_000_000);
    return { status: 'stale', reason: 'oversized', lastRunAt, ageHours, error: `pulled ${mb} MB in one run` };
  }
  return { status: 'fresh', lastRunAt: lastRunAt as string, ageHours };
}

interface Deps {
  now?: () => Date;
  readReceipt: (target: BackupTarget) => string | null;
}

function readReceiptFile(dataDir: string, target: BackupTarget): string | null {
  try {
    return fs.readFileSync(DEFAULT_RECEIPTS[target](dataDir), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

const staleSince = new Map<BackupTarget, { signature: string; recordedAt: number }>();

const PERSISTED_LOOKUP_LIMIT = 200;

function persistedStale(target: BackupTarget): boolean {
  try {
    const rows = getRuntimeEvents({ kinds: ['backup.stale', 'backup.recovered'], limit: PERSISTED_LOOKUP_LIMIT });
    for (const row of rows) {
      const detail = JSON.parse(row.detail_json) as { target?: unknown };
      if (detail.target === target) return row.kind === 'backup.stale';
    }
  } catch (err) {
    log.warn('backup-freshness: cannot read earlier backup events; recovery left to the next stale cycle', {
      target,
      err: err instanceof Error ? err.message : String(err),
    });
  }
  return false;
}

export function resetBackupFreshnessState(): void {
  staleSince.clear();
}

export function checkBackupFreshness(deps: Deps): Record<BackupTarget, BackupHealth> {
  const now = (deps.now ?? (() => new Date()))();
  const read = deps.readReceipt;
  const results = {} as Record<BackupTarget, BackupHealth>;
  for (const target of Object.keys(DEFAULT_RECEIPTS) as BackupTarget[]) {
    let health: BackupHealth;
    try {
      health = assessReceipt(read(target), now);
    } catch (err) {
      health = {
        status: 'stale',
        reason: 'failed',
        lastRunAt: null,
        ageHours: null,
        error: `cannot read receipt: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    results[target] = health;
    const previous = staleSince.get(target);
    if (health.status === 'stale') {
      const signature = `${health.reason}:${health.lastRunAt ?? ''}`;
      const due =
        !previous || previous.signature !== signature || now.getTime() - previous.recordedAt >= REPEAT_WHILE_STALE_MS;
      if (!due) continue;
      recordRuntimeEvent({
        severity: 'warn',
        summary:
          health.reason === 'failed'
            ? `备份 ${target} 最近一次运行失败`
            : health.reason === 'oversized'
              ? `备份 ${target} 单次传输超过 1 GB`
              : `备份 ${target} 已超过 ${MAX_AGE_HOURS} 小时没有完成`,
        detail: {
          kind: 'backup.stale',
          target,
          reason: health.reason,
          lastRunAt: health.lastRunAt,
          ageHours: health.ageHours,
          error: health.error,
        },
      });
      staleSince.set(target, { signature, recordedAt: now.getTime() });
    } else if (health.status === 'fresh' && (previous || persistedStale(target))) {
      recordRuntimeEvent({
        severity: 'warn',
        summary: `备份 ${target} 已恢复`,
        detail: {
          kind: 'backup.recovered',
          target,
          lastRunAt: health.lastRunAt,
          ageHours: health.ageHours,
          error: '',
        },
      });
      staleSince.delete(target);
    }
  }
  return results;
}

let periodicTask: NonOverlappingPeriodicTask | null = null;
const alreadyStopped = Promise.resolve();

export function startBackupFreshnessCheck(dataDir: string): void {
  if (periodicTask && !periodicTask.isStopped()) {
    log.info('backup freshness check already running, skipping double-start');
    return;
  }
  periodicTask = createNonOverlappingPeriodicTask({
    intervalMs: CHECK_INTERVAL_MS,
    runImmediately: true,
    unrefTimer: true,
    tick: async () => {
      try {
        checkBackupFreshness({ readReceipt: (target) => readReceiptFile(dataDir, target) });
      } catch (err) {
        log.warn('backup-freshness: check failed; will retry next tick', {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    },
  });
  periodicTask.start();
  log.info('backup freshness check started', { intervalMs: CHECK_INTERVAL_MS });
}

export async function stopBackupFreshnessCheck(): Promise<void> {
  await (periodicTask?.stop() ?? alreadyStopped);
}
