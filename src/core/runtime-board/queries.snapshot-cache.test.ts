import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb } from '../../shared/db/connection.js';
import { queryRuntimeBoardSnapshotV2 } from './queries.js';
import { invalidateSnapshotCache, resetSnapshotCacheForTests } from './snapshot-cache.js';
import * as snapshotV2 from './snapshot-v2.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

beforeEach(() => {
  initMigratedTestDb();
  resetSnapshotCacheForTests();
});

afterEach(() => {
  resetSnapshotCacheForTests();
  closeDb();
  vi.restoreAllMocks();
});

describe('queryRuntimeBoardSnapshotV2 — cache wiring (E-028)', () => {
  it('(a) two rapid reads return the same object — the endpoint is cache-backed', () => {
    const collectSpy = vi.spyOn(snapshotV2, 'collectRuntimeBoardSnapshotV2');

    const first = queryRuntimeBoardSnapshotV2();
    const second = queryRuntimeBoardSnapshotV2();

    expect(second).toBe(first);
    expect(collectSpy).toHaveBeenCalledTimes(1);
  });

  it('(a2) reads are stable across many calls within the TTL window', () => {
    const first = queryRuntimeBoardSnapshotV2();
    for (let i = 0; i < 5; i++) {
      expect(queryRuntimeBoardSnapshotV2()).toBe(first);
    }
  });

  it('(b) invalidateSnapshotCache() makes the next read re-collect, behind the request', async () => {
    const collectSpy = vi.spyOn(snapshotV2, 'collectRuntimeBoardSnapshotV2');

    const before = queryRuntimeBoardSnapshotV2();
    expect(collectSpy).toHaveBeenCalledTimes(1);

    invalidateSnapshotCache();

    expect(queryRuntimeBoardSnapshotV2()).toBe(before);
    await new Promise((resolve) => setImmediate(resolve));
    const after = queryRuntimeBoardSnapshotV2();
    expect(after).not.toBe(before);
    expect(collectSpy).toHaveBeenCalledTimes(2);
  });
});
