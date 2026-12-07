import crypto from 'node:crypto';
import path from 'node:path';

import { DATA_DIR } from '../config.js';
import { readHostLock } from '../host-runtime/host-lock.js';

import { getDb } from '../db/connection.js';
import { log } from '../log.js';

export type LeaseMode = 'shared' | 'exclusive';

export interface StorageLeaseRow {
  resource_key: string;
  holder_id: string;
  mode: LeaseMode;
  operation_id: string;
  holder_pid: number;
  holder_nonce: string;
  holder_process_started_at: string;
  host_start_nonce: string | null;
  expires_at: string;
  renewed_at: string;
}

export class StorageLeaseConflictError extends Error {
  constructor(
    readonly resourceKey: string,
    readonly conflictingHolders: string[],
    message: string,
  ) {
    super(message);
    this.name = 'StorageLeaseConflictError';
  }
}

export interface AcquireInput {
  resourceKey: string;
  holderId: string;
  operationId: string;
  hostStartNonce?: string | null;
  ttlMs?: number;
  now?: Date;
  pid?: number;
  processStartedAt?: string;
}

const DEFAULT_TTL_MS = 5 * 60 * 1000;

function reclaimable(row: StorageLeaseRow, hostLockNonce: string | null): boolean {
  if (isProcessAlive(row.holder_pid)) return false;
  if (row.host_start_nonce !== null) return row.host_start_nonce !== hostLockNonce;
  return true;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export function acquireStorageLease(mode: LeaseMode, input: AcquireInput): StorageLeaseRow {
  const now = input.now ?? new Date();
  const row: StorageLeaseRow = {
    resource_key: input.resourceKey,
    holder_id: input.holderId,
    mode,
    operation_id: input.operationId,
    holder_pid: input.pid ?? process.pid,
    holder_nonce: crypto.randomUUID(),
    holder_process_started_at: input.processStartedAt ?? new Date(Date.now() - process.uptime() * 1000).toISOString(),
    host_start_nonce: input.hostStartNonce ?? null,
    expires_at: new Date(now.getTime() + (input.ttlMs ?? DEFAULT_TTL_MS)).toISOString(),
    renewed_at: now.toISOString(),
  };

  const run = getDb().transaction((): StorageLeaseRow => {
    const existing = getDb()
      .prepare(`SELECT * FROM storage_operation_leases WHERE resource_key = ?`)
      .all(input.resourceKey) as StorageLeaseRow[];

    const hostLockNonce = currentHostLockNonce();
    const live: StorageLeaseRow[] = [];
    for (const candidate of existing) {
      if (candidate.holder_id === input.holderId) continue;
      const expired = new Date(candidate.expires_at).getTime() <= now.getTime();
      if (expired && reclaimable(candidate, hostLockNonce)) {
        getDb()
          .prepare(`DELETE FROM storage_operation_leases WHERE resource_key = ? AND holder_id = ?`)
          .run(candidate.resource_key, candidate.holder_id);
        log.info('Reclaimed a dead storage lease', {
          resourceKey: candidate.resource_key,
          holderId: candidate.holder_id,
          holderPid: candidate.holder_pid,
        });
        continue;
      }
      live.push(candidate);
    }

    const blockers = live.filter((other) => mode === 'exclusive' || other.mode === 'exclusive');
    if (blockers.length > 0) {
      throw new StorageLeaseConflictError(
        input.resourceKey,
        blockers.map((b) => b.holder_id),
        `${mode} lease on ${input.resourceKey} conflicts with ${blockers.length} live holder(s): ` +
          blockers.map((b) => `${b.holder_id}(${b.mode})`).join(', '),
      );
    }

    getDb()
      .prepare(
        `INSERT INTO storage_operation_leases
           (resource_key, holder_id, mode, operation_id, holder_pid, holder_nonce,
            holder_process_started_at, host_start_nonce, expires_at, renewed_at)
         VALUES (@resource_key, @holder_id, @mode, @operation_id, @holder_pid, @holder_nonce,
                 @holder_process_started_at, @host_start_nonce, @expires_at, @renewed_at)
         ON CONFLICT(resource_key, holder_id) DO UPDATE SET
           mode = excluded.mode, operation_id = excluded.operation_id,
           expires_at = excluded.expires_at, renewed_at = excluded.renewed_at`,
      )
      .run(row);
    return row;
  });

  return run.immediate();
}

export const acquireSharedStorageLease = (input: AcquireInput): StorageLeaseRow => acquireStorageLease('shared', input);
export const acquireExclusiveStorageLease = (input: AcquireInput): StorageLeaseRow =>
  acquireStorageLease('exclusive', input);

export function renewStorageLease(resourceKey: string, holderId: string, ttlMs = DEFAULT_TTL_MS): boolean {
  const now = new Date();
  const result = getDb()
    .prepare(
      `UPDATE storage_operation_leases SET expires_at = ?, renewed_at = ?
       WHERE resource_key = ? AND holder_id = ?`,
    )
    .run(new Date(now.getTime() + ttlMs).toISOString(), now.toISOString(), resourceKey, holderId);
  return result.changes > 0;
}

export function releaseStorageLease(resourceKey: string, holderId: string): void {
  getDb()
    .prepare(`DELETE FROM storage_operation_leases WHERE resource_key = ? AND holder_id = ?`)
    .run(resourceKey, holderId);
}

export function listStorageLeases(resourceKey?: string): StorageLeaseRow[] {
  return resourceKey
    ? (getDb()
        .prepare(`SELECT * FROM storage_operation_leases WHERE resource_key = ? ORDER BY holder_id`)
        .all(resourceKey) as StorageLeaseRow[])
    : (getDb()
        .prepare(`SELECT * FROM storage_operation_leases ORDER BY resource_key, holder_id`)
        .all() as StorageLeaseRow[]);
}

function currentHostLockNonce(): string | null {
  try {
    return readHostLock(path.join(DATA_DIR, 'host-runtime.lock'))?.startNonce ?? null;
  } catch {
    return null;
  }
}
