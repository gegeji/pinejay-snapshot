import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, createAgentGroup, getDb } from '../../shared/db/index.js';
import { createReviewRun, getReviewRun } from '../../shared/db/review-runs.js';
import { getReviewSnapshotRetry } from '../../shared/db/review-snapshot-retries.js';
import { createSession } from '../../shared/db/sessions.js';
import type { AgentGroup } from '../../shared/types.js';
import { settleAbandonedRuns, wasClosedWithoutReport } from './run-ledger.js';
import { createRetrospectiveUpkeep, createSnapshotPruner, pruneReviewSnapshots } from './upkeep.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const NOW = new Date('2026-10-03T12:00:00.000Z');

beforeEach(() => {
  initMigratedTestDb();
  createAgentGroup({ id: 'g', name: 'g', folder: 'g', created_at: NOW.toISOString() });
  createSession({
    id: 's',
    agent_group_id: 'g',
    messaging_group_id: null,
    thread_id: null,
    status: 'active',
    container_status: 'idle',
    last_active: NOW.toISOString(),
    created_at: NOW.toISOString(),
  });
});

afterEach(() => {
  closeDb();
});

function run(createdAt: string, snapshotSeq = 4) {
  return createReviewRun({ agentGroupId: 'g', sessionId: 's', source: 'sweep', snapshotSeq, createdAt });
}

function failureEvents(): number {
  return (
    getDb().prepare(`SELECT COUNT(*) AS n FROM runtime_events WHERE kind = 'agent.review-fork-failed'`).get() as {
      n: number;
    }
  ).n;
}

describe('settleAbandonedRuns', () => {
  it('closes runs past the report deadline with the marker, one event each and a snapshot failure', () => {
    const recent = run('2026-10-03T10:00:00.000Z', 4);
    const fresh = run('2026-10-03T11:30:00.000Z', 6);

    const closed = settleAbandonedRuns(NOW);

    expect(closed.map((entry) => entry.id)).toEqual([recent.id]);
    expect(getReviewRun(recent.id)).toMatchObject({ status: 'timeout', verdict: 'failed', reportMessageId: null });
    expect(wasClosedWithoutReport(recent.id)).toBe(true);
    expect(getReviewRun(fresh.id)?.status).toBe('dispatched');
    expect(failureEvents()).toBe(1);
    expect(getReviewSnapshotRetry('s', 4)).toMatchObject({ lastErrorClass: 'timeout' });

    expect(settleAbandonedRuns(NOW)).toEqual([]);
    expect(failureEvents()).toBe(1);
  });

  it('closes long-abandoned runs quietly', () => {
    const old = run('2026-09-20T00:00:00.000Z');
    settleAbandonedRuns(NOW);
    expect(getReviewRun(old.id)?.status).toBe('timeout');
    expect(failureEvents()).toBe(0);
  });
});

describe('snapshot pruning', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'retrospective-snapshots-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function snapshot(groupDir: string, name: string, ageDays: number): string {
    const dir = path.join(groupDir, '.review-snapshot', name);
    fs.mkdirSync(dir, { recursive: true });
    const at = new Date(NOW.getTime() - ageDays * 86_400_000);
    fs.utimesSync(dir, at, at);
    return dir;
  }

  it('removes only directories past the retention and the root once empty', () => {
    const groupDir = path.join(root, 'g');
    const old = snapshot(groupDir, 'old', 40);
    const kept = snapshot(groupDir, 'kept', 2);
    expect(pruneReviewSnapshots(groupDir, NOW)).toEqual([old]);
    expect(fs.existsSync(kept)).toBe(true);

    fs.utimesSync(kept, new Date(0), new Date(0));
    pruneReviewSnapshots(groupDir, NOW);
    expect(fs.existsSync(path.join(groupDir, '.review-snapshot'))).toBe(false);
    expect(pruneReviewSnapshots(path.join(root, 'none'), NOW)).toEqual([]);
  });

  it('visits one group per call, round robin', () => {
    const groups = ['b', 'a'].map((folder) => ({ id: folder, folder }) as AgentGroup);
    for (const group of groups) snapshot(path.join(root, group.folder), 'old', 40);
    const prune = createSnapshotPruner(
      () => groups,
      (group) => path.join(root, group.folder),
    );

    prune(NOW);
    expect(fs.existsSync(path.join(root, 'a', '.review-snapshot'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'b', '.review-snapshot'))).toBe(true);
    prune(NOW);
    expect(fs.existsSync(path.join(root, 'b', '.review-snapshot'))).toBe(false);
  });
});

describe('retrospective upkeep job', () => {
  it('settles abandoned runs and keeps a failed prune out of the extension boundary', () => {
    const stale = run('2026-10-03T10:00:00.000Z');
    const job = createRetrospectiveUpkeep(() => {
      throw new Error('EACCES: permission denied');
    });
    expect(() => job({ now: NOW })).not.toThrow();
    expect(getReviewRun(stale.id)?.status).toBe('timeout');
  });
});
