import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, initDb } from '../db/connection.js';
import { runMigrations } from '../db/migrations/index.js';

import {
  StorageLeaseConflictError,
  acquireExclusiveStorageLease,
  acquireSharedStorageLease,
  listStorageLeases,
  releaseStorageLease,
  renewStorageLease,
} from './leases.js';

let dir: string;
const KEY = 'session:sess-1';

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-leases-'));
  runMigrations(initDb(path.join(dir, 'v2.db')));
});

afterEach(() => {
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('storage leases', () => {
  it('lets two spawns share the same session', () => {
    acquireSharedStorageLease({ resourceKey: KEY, holderId: 'spawn-a', operationId: 'op-a' });
    acquireSharedStorageLease({ resourceKey: KEY, holderId: 'spawn-b', operationId: 'op-b' });

    expect(listStorageLeases(KEY)).toHaveLength(2);
  });

  it('refuses an exclusive lease while any shared holder is live', () => {
    acquireSharedStorageLease({ resourceKey: KEY, holderId: 'spawn-a', operationId: 'op-a' });

    expect(() => acquireExclusiveStorageLease({ resourceKey: KEY, holderId: 'cleanup', operationId: 'op-c' })).toThrow(
      StorageLeaseConflictError,
    );
  });

  it('refuses a shared lease while an exclusive holder is live', () => {
    acquireExclusiveStorageLease({ resourceKey: KEY, holderId: 'archive', operationId: 'op-x' });

    expect(() => acquireSharedStorageLease({ resourceKey: KEY, holderId: 'spawn', operationId: 'op-s' })).toThrow(
      StorageLeaseConflictError,
    );
  });

  it('names the conflicting holders, so a refusal is diagnosable', () => {
    acquireSharedStorageLease({ resourceKey: KEY, holderId: 'spawn-a', operationId: 'op-a' });
    try {
      acquireExclusiveStorageLease({ resourceKey: KEY, holderId: 'cleanup', operationId: 'op-c' });
      throw new Error('expected a conflict');
    } catch (error) {
      expect((error as StorageLeaseConflictError).conflictingHolders).toEqual(['spawn-a']);
    }
  });

  it('does not reclaim an expired lease whose holder is still alive', () => {
    acquireSharedStorageLease({
      resourceKey: KEY,
      holderId: 'slow',
      operationId: 'op-slow',
      ttlMs: -1000,
      pid: process.pid,
    });

    expect(() => acquireExclusiveStorageLease({ resourceKey: KEY, holderId: 'cleanup', operationId: 'op-c' })).toThrow(
      StorageLeaseConflictError,
    );
  });

  it('reclaims an expired lease whose holder is gone', () => {
    acquireSharedStorageLease({
      resourceKey: KEY,
      holderId: 'dead',
      operationId: 'op-dead',
      ttlMs: -1000,
      pid: 4194304,
    });

    expect(() =>
      acquireExclusiveStorageLease({ resourceKey: KEY, holderId: 'cleanup', operationId: 'op-c' }),
    ).not.toThrow();
  });

  it('lets a holder re-take its own lease without conflicting with itself', () => {
    acquireExclusiveStorageLease({ resourceKey: KEY, holderId: 'cleanup', operationId: 'op-c' });

    expect(() =>
      acquireExclusiveStorageLease({ resourceKey: KEY, holderId: 'cleanup', operationId: 'op-c' }),
    ).not.toThrow();
    expect(listStorageLeases(KEY)).toHaveLength(1);
  });

  it('renews and releases', () => {
    acquireSharedStorageLease({ resourceKey: KEY, holderId: 'spawn', operationId: 'op-s' });

    expect(renewStorageLease(KEY, 'spawn')).toBe(true);
    releaseStorageLease(KEY, 'spawn');
    expect(listStorageLeases(KEY)).toEqual([]);
    expect(renewStorageLease(KEY, 'spawn')).toBe(false);
  });

  it('keeps different resources independent', () => {
    acquireExclusiveStorageLease({ resourceKey: 'session:a', holderId: 'cleanup', operationId: 'op-1' });

    expect(() =>
      acquireExclusiveStorageLease({ resourceKey: 'session:b', holderId: 'cleanup', operationId: 'op-2' }),
    ).not.toThrow();
  });
});
