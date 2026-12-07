import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { RuntimeEventDetail, RuntimeEventSeverity } from '../contracts/shared/runtime-event-kinds.js';

export const COMPACTION_MIN_RECLAIM_BYTES = 64 * 1024 * 1024;
export const COMPACTION_MIN_RECLAIM_RATIO = 0.25;
export const COMPACTION_DISK_MARGIN_BYTES = 256 * 1024 * 1024;

export type StartupCompactionResult =
  | { outcome: 'not-needed'; sizeBytes: number; reclaimableBytes: number }
  | {
      outcome: 'vacuumed';
      sizeBeforeBytes: number;
      sizeAfterBytes: number;
      reclaimableBytes: number;
      elapsedMs: number;
    }
  | {
      outcome: 'skipped-low-disk' | 'failed';
      sizeBytes: number;
      reclaimableBytes: number;
      requiredFreeBytes: number;
      availableFreeBytes: number;
      directory: string;
      error: string;
      elapsedMs: number;
    };

export interface StartupCompactionDeps {
  freeBytes?: (dir: string) => number;
  tempDir?: () => string;
  now?: () => number;
  minReclaimBytes?: number;
  minReclaimRatio?: number;
}

function statfsFreeBytes(dir: string): number {
  const stat = fs.statfsSync(dir);
  return stat.bavail * stat.bsize;
}

/**
 * SQLite's unix VFS picks the first usable directory in this order for
 * temporary files, VACUUM's full copy of the database included. Node's
 * os.tmpdir() stops at TMPDIR and /tmp, which on a server is often a small
 * tmpfs while SQLite would really write to /var/tmp.
 */
export function sqliteTempDir(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [env.SQLITE_TMPDIR, env.TMPDIR, '/var/tmp', '/usr/tmp', '/tmp'];
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
      fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
      return dir;
    } catch {}
  }
  return '.';
}

export function compactDatabaseAtStartup(
  db: Database.Database,
  dbPath: string,
  deps: StartupCompactionDeps = {},
): StartupCompactionResult {
  const now = deps.now ?? Date.now;
  const pageSize = db.pragma('page_size', { simple: true }) as number;
  const pageCount = db.pragma('page_count', { simple: true }) as number;
  const freePages = db.pragma('freelist_count', { simple: true }) as number;
  const sizeBytes = pageCount * pageSize;
  const reclaimableBytes = freePages * pageSize;
  const minBytes = deps.minReclaimBytes ?? COMPACTION_MIN_RECLAIM_BYTES;
  const minRatio = deps.minReclaimRatio ?? COMPACTION_MIN_RECLAIM_RATIO;
  if (reclaimableBytes < minBytes || reclaimableBytes < sizeBytes * minRatio) {
    return { outcome: 'not-needed', sizeBytes, reclaimableBytes };
  }

  const liveBytes = sizeBytes - reclaimableBytes;
  const dbDir = path.dirname(path.resolve(dbPath));
  const tempDir = (deps.tempDir ?? sqliteTempDir)();
  const freeBytes = deps.freeBytes ?? statfsFreeBytes;
  const sameDevice = (() => {
    try {
      return fs.statSync(dbDir).dev === fs.statSync(tempDir).dev;
    } catch {
      return false;
    }
  })();
  const checks = sameDevice
    ? [{ directory: dbDir, required: 2 * liveBytes + COMPACTION_DISK_MARGIN_BYTES }]
    : [
        { directory: dbDir, required: liveBytes + COMPACTION_DISK_MARGIN_BYTES },
        { directory: tempDir, required: liveBytes + COMPACTION_DISK_MARGIN_BYTES },
      ];
  let lastAvailable = 0;
  for (const check of checks) {
    let available: number;
    try {
      available = freeBytes(check.directory);
    } catch (error) {
      return {
        outcome: 'skipped-low-disk',
        sizeBytes,
        reclaimableBytes,
        requiredFreeBytes: check.required,
        availableFreeBytes: 0,
        directory: check.directory,
        error: `cannot read free space: ${(error as Error).message}`,
        elapsedMs: 0,
      };
    }
    lastAvailable = available;
    if (available < check.required) {
      return {
        outcome: 'skipped-low-disk',
        sizeBytes,
        reclaimableBytes,
        requiredFreeBytes: check.required,
        availableFreeBytes: available,
        directory: check.directory,
        error: `VACUUM needs ${check.required} free bytes in ${check.directory}; ${available} available`,
        elapsedMs: 0,
      };
    }
  }

  const started = now();
  try {
    db.exec('VACUUM');
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch (error) {
    return {
      outcome: 'failed',
      sizeBytes,
      reclaimableBytes,
      requiredFreeBytes: checks[checks.length - 1].required,
      availableFreeBytes: lastAvailable,
      directory: checks[checks.length - 1].directory,
      error: (error as Error).message,
      elapsedMs: now() - started,
    };
  }
  const sizeAfterBytes =
    (db.pragma('page_count', { simple: true }) as number) * (db.pragma('page_size', { simple: true }) as number);
  return {
    outcome: 'vacuumed',
    sizeBeforeBytes: sizeBytes,
    sizeAfterBytes,
    reclaimableBytes,
    elapsedMs: now() - started,
  };
}

export function compactionRuntimeEvent(
  database: string,
  result: StartupCompactionResult,
): { severity: RuntimeEventSeverity; summary: string; detail: RuntimeEventDetail } | null {
  if (result.outcome === 'not-needed') return null;
  if (result.outcome === 'vacuumed') {
    return {
      severity: 'info',
      summary: `${database} VACUUM ${result.sizeBeforeBytes} -> ${result.sizeAfterBytes} bytes in ${result.elapsedMs} ms`,
      detail: {
        kind: 'storage.db-vacuumed',
        database,
        sizeBeforeBytes: result.sizeBeforeBytes,
        sizeAfterBytes: result.sizeAfterBytes,
        reclaimableBytes: result.reclaimableBytes,
        elapsedMs: result.elapsedMs,
      },
    };
  }
  return {
    severity: 'warn',
    summary: `${database} VACUUM ${result.outcome === 'failed' ? 'failed' : 'skipped: not enough free disk'}`,
    detail: {
      kind: 'storage.db-vacuum-skipped',
      database,
      reason: result.outcome === 'failed' ? 'failed' : 'low-disk',
      error: result.error,
      directory: result.directory,
      sizeBytes: result.sizeBytes,
      reclaimableBytes: result.reclaimableBytes,
      requiredFreeBytes: result.requiredFreeBytes,
      availableFreeBytes: result.availableFreeBytes,
      elapsedMs: result.elapsedMs,
    },
  };
}
