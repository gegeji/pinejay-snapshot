import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  _testOnly_resetRuntimeNowSampler,
  getRuntimeNowSnapshot,
  maybeSampleRuntimeNow,
  DATA_DIR_SIZE_REFRESH_MS,
  RUNTIME_NOW_SAMPLE_THROTTLE_MS,
  sampleRuntimeNow,
  type RuntimeNowSnapshot,
  type SampleRuntimeNowDeps,
} from './now-sampler.js';
import type { UsageSummary } from '../../core/runtime-board/usage-ledger.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-now-sampler-'));
  _testOnly_resetRuntimeNowSampler();
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  _testOnly_resetRuntimeNowSampler();
});

function fakeUsageSummary(today: Partial<UsageSummary['today']>): UsageSummary {
  const rollup = {
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    costKnown: false,
    estimatedCostUsd: 0,
    turnCount: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheReadKnownTurns: 0,
    cacheWriteKnownTurns: 0,
    costKnownTurns: 0,
    unpricedTurns: 0,
    hasPreCutoverTurns: false,
    ...today,
  };
  return {
    today: rollup,
    last7d: rollup,
    thisMonth: rollup,
    allTime: rollup,
    usageAccountingCutoverAt: '2026-09-08T18:08:18.000Z',
    hasPreCutoverTurns: false,
  };
}

function workingDeps(): Required<Omit<SampleRuntimeNowDeps, 'centralDbPath' | 'dataDir'>> & {
  centralDbPath: string;
  dataDir: string;
} {
  const centralDbPath = path.join(tmpDir, 'v2.db');
  fs.writeFileSync(centralDbPath, Buffer.alloc(2 * 1024 * 1024));
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(path.join(dataDir, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'a.txt'), Buffer.alloc(1024 * 1024));
  fs.writeFileSync(path.join(dataDir, 'nested', 'b.txt'), Buffer.alloc(1024 * 1024));

  return {
    centralDbPath,
    dataDir,
    listContainersImpl: () => [{ name: 'nanoclaw-v2-g1-123' }, { name: 'nanoclaw-v2-orphan-456' }],
    listActiveContainerSessionsImpl: () => [
      { sessionId: 'sess-1', containerName: 'nanoclaw-v2-g1-123', agentGroupId: 'g1' },
    ],
    getActiveSessionCountSinceImpl: () => 2,
    getActiveContainerCountImpl: () => 1,
    queryUsageSummaryImpl: () => fakeUsageSummary({ costUsd: 1.23, costKnown: true, tokensIn: 100, tokensOut: 50 }),
  };
}

describe('sampleRuntimeNow — assembly', () => {
  it('assembles every field from its injected dependency', async () => {
    const deps = workingDeps();
    const snapshot = await sampleRuntimeNow({ now: Date.parse('2026-08-03T00:00:00.000Z'), ...deps });

    expect(snapshot.sampledAt).toBe('2026-08-03T00:00:00.000Z');
    expect(snapshot.containers.running).toBe(2);
    expect(snapshot.containers.list).toEqual([
      { name: 'nanoclaw-v2-g1-123', sessionId: 'sess-1', group: 'g1' },
      { name: 'nanoclaw-v2-orphan-456', sessionId: null, group: null },
    ]);
    expect(snapshot.resources.dbSizeMb).toBe(2);
    expect(snapshot.resources.dataDirMb).toBe(2);
    expect(typeof snapshot.resources.hostRssMb).toBe('number');
    expect(snapshot.resources.hostRssMb).toBeGreaterThan(0);
    expect(snapshot.sessions).toEqual({ active: 2, running: 1 });
    expect(snapshot.cost).toEqual({ todayUsd: 1.23, todayTokens: 150 });
  });

  it('sessions.active queries a 24h-ago cutoff, not a lifetime/all-session count', async () => {
    const deps = workingDeps();
    let receivedSinceIso: string | null = null;
    deps.getActiveSessionCountSinceImpl = (sinceIso: string) => {
      receivedSinceIso = sinceIso;
      return 7;
    };

    const now = Date.parse('2026-08-03T12:00:00.000Z');
    const snapshot = await sampleRuntimeNow({ now, ...deps });

    expect(receivedSinceIso).toBe('2026-08-02T12:00:00.000Z');
    expect(snapshot.sessions.active).toBe(7);
  });

  it('reports today.tokensIn + tokensOut as todayTokens even when cost is unknown (zero is a real value, not a sampling failure)', async () => {
    const deps = workingDeps();
    deps.queryUsageSummaryImpl = () => fakeUsageSummary({ costKnown: false, tokensIn: 10, tokensOut: 5 });

    const snapshot = await sampleRuntimeNow({ now: Date.now(), ...deps });

    expect(snapshot.cost).toEqual({ todayUsd: null, todayTokens: 15 });
  });
});

describe('sampleRuntimeNow — missing-data fallback', () => {
  it('nulls only the containers field when container listing throws, leaving every other field intact', async () => {
    const deps = workingDeps();
    deps.listContainersImpl = () => {
      throw new Error('container ls timed out');
    };

    const snapshot = await sampleRuntimeNow({ now: Date.now(), ...deps });

    expect(snapshot.containers).toEqual({ running: null, list: null });
    expect(snapshot.sessions).toEqual({ active: 2, running: 1 });
    expect(snapshot.cost.todayUsd).toBe(1.23);
    expect(snapshot.resources.dbSizeMb).toBe(2);
  });

  it('nulls only resources.dbSizeMb when the central DB file is missing', async () => {
    const deps = workingDeps();
    deps.centralDbPath = path.join(tmpDir, 'does-not-exist.db');

    const snapshot = await sampleRuntimeNow({ now: Date.now(), ...deps });

    expect(snapshot.resources.dbSizeMb).toBeNull();
    expect(snapshot.resources.dataDirMb).toBe(2);
    expect(typeof snapshot.resources.hostRssMb).toBe('number');
  });

  it('nulls only resources.dataDirMb when the data dir is missing', async () => {
    const deps = workingDeps();
    deps.dataDir = path.join(tmpDir, 'does-not-exist-dir');

    const snapshot = await sampleRuntimeNow({ now: Date.now(), ...deps });

    expect(snapshot.resources.dataDirMb).toBeNull();
    expect(snapshot.resources.dbSizeMb).toBe(2);
  });

  it('nulls only sessions when the active-sessions read throws', async () => {
    const deps = workingDeps();
    deps.getActiveSessionCountSinceImpl = () => {
      throw new Error('central DB not initialized');
    };

    const snapshot = await sampleRuntimeNow({ now: Date.now(), ...deps });

    expect(snapshot.sessions).toEqual({ active: null, running: null });
    expect(snapshot.containers.running).toBe(2);
  });

  it('nulls only cost when the usage-ledger query throws', async () => {
    const deps = workingDeps();
    deps.queryUsageSummaryImpl = () => {
      throw new Error('usage_turns read failed');
    };

    const snapshot = await sampleRuntimeNow({ now: Date.now(), ...deps });

    expect(snapshot.cost).toEqual({ todayUsd: null, todayTokens: null });
    expect(snapshot.sessions).toEqual({ active: 2, running: 1 });
  });

  it('never throws even when every dependency fails at once', async () => {
    const snapshot = await sampleRuntimeNow({
      now: Date.now(),
      centralDbPath: path.join(tmpDir, 'missing.db'),
      dataDir: path.join(tmpDir, 'missing-dir'),
      listContainersImpl: () => {
        throw new Error('boom');
      },
      getActiveSessionCountSinceImpl: () => {
        throw new Error('boom');
      },
      queryUsageSummaryImpl: () => {
        throw new Error('boom');
      },
    });

    expect(snapshot.containers).toEqual({ running: null, list: null });
    expect(snapshot.resources.dbSizeMb).toBeNull();
    expect(snapshot.resources.dataDirMb).toBeNull();
    expect(snapshot.sessions).toEqual({ active: null, running: null });
    expect(snapshot.cost).toEqual({ todayUsd: null, todayTokens: null });
    expect(typeof snapshot.resources.hostRssMb).toBe('number');
  });
});

describe('/api/runtime-board/now — response shape', () => {
  it('matches the documented contract exactly, field for field', async () => {
    const deps = workingDeps();
    const snapshot = await sampleRuntimeNow({ now: Date.parse('2026-08-03T00:00:00.000Z'), ...deps });

    const expectedShape: RuntimeNowSnapshot = {
      sampledAt: '2026-08-03T00:00:00.000Z',
      containers: {
        running: 2,
        list: [
          { name: 'nanoclaw-v2-g1-123', sessionId: 'sess-1', group: 'g1' },
          { name: 'nanoclaw-v2-orphan-456', sessionId: null, group: null },
        ],
      },
      resources: {
        hostRssMb: snapshot.resources.hostRssMb,
        cpuLoad1m: snapshot.resources.cpuLoad1m,
        dbSizeMb: 2,
        dataDirMb: 2,
      },
      sessions: { active: 2, running: 1 },
      cost: { todayUsd: 1.23, todayTokens: 150 },
    };
    expect(snapshot).toEqual(expectedShape);
  });

  it('renders the fully-unsampled shape before any tick has run', async () => {
    expect(getRuntimeNowSnapshot({ statePath: path.join(tmpDir, 'never-written.json') })).toEqual({
      sampledAt: null,
      containers: { running: null, list: null },
      resources: { hostRssMb: null, cpuLoad1m: null, dbSizeMb: null, dataDirMb: null },
      sessions: { active: null, running: null },
      cost: { todayUsd: null, todayTokens: null },
    });
  });
});

describe('maybeSampleRuntimeNow — throttle + persistence + singleton wiring', () => {
  it('throttles: a second call inside the window is a no-op and does not move the in-memory singleton', async () => {
    const deps = workingDeps();
    const statePath = path.join(tmpDir, 'runtime-now.json');
    const t0 = Date.parse('2026-08-03T00:00:00.000Z');

    const first = await maybeSampleRuntimeNow({ now: t0, statePath, ...deps });
    expect(first).not.toBeNull();

    const withinWindow = await maybeSampleRuntimeNow({
      now: t0 + RUNTIME_NOW_SAMPLE_THROTTLE_MS - 1,
      statePath,
      ...deps,
    });
    expect(withinWindow).toBeNull();
    expect(getRuntimeNowSnapshot({ statePath })).toEqual(first);
  });

  it('samples again once the throttle window has elapsed', async () => {
    const deps = workingDeps();
    const statePath = path.join(tmpDir, 'runtime-now.json');
    const t0 = Date.parse('2026-08-03T00:00:00.000Z');

    await maybeSampleRuntimeNow({ now: t0, statePath, ...deps });
    const second = await maybeSampleRuntimeNow({ now: t0 + RUNTIME_NOW_SAMPLE_THROTTLE_MS, statePath, ...deps });

    expect(second).not.toBeNull();
    expect(second!.sampledAt).toBe(new Date(t0 + RUNTIME_NOW_SAMPLE_THROTTLE_MS).toISOString());
  });

  it('starts no second sample while one is still running', async () => {
    const deps = workingDeps();
    const statePath = path.join(tmpDir, 'runtime-now.json');
    const t0 = Date.parse('2026-08-03T00:00:00.000Z');
    let finishListing!: (containers: []) => void;
    deps.listContainersImpl = () => new Promise((resolve) => (finishListing = resolve));

    const first = maybeSampleRuntimeNow({ now: t0, statePath, ...deps });
    const overlapping = await maybeSampleRuntimeNow({ now: t0 + RUNTIME_NOW_SAMPLE_THROTTLE_MS, statePath, ...deps });
    expect(overlapping).toBeNull();

    finishListing([]);
    expect(await first).not.toBeNull();
  });

  it('keeps the data dir size between walks and walks again once it is old enough', async () => {
    const deps = workingDeps();
    const t0 = Date.parse('2026-08-03T00:00:00.000Z');
    const first = await sampleRuntimeNow({ now: t0, ...deps });
    fs.writeFileSync(path.join(deps.dataDir, 'c.txt'), Buffer.alloc(1024 * 1024));

    const soon = await sampleRuntimeNow({ now: t0 + DATA_DIR_SIZE_REFRESH_MS - 1, ...deps });
    expect(soon.resources.dataDirMb).toBe(first.resources.dataDirMb);

    const later = await sampleRuntimeNow({ now: t0 + DATA_DIR_SIZE_REFRESH_MS, ...deps });
    expect(later.resources.dataDirMb).toBe(first.resources.dataDirMb! + 1);
  });

  it('persists the snapshot to disk so getRuntimeNowSnapshot survives an in-memory reset (host-restart fallback)', async () => {
    const deps = workingDeps();
    const statePath = path.join(tmpDir, 'runtime-now.json');
    const sampled = await maybeSampleRuntimeNow({ now: Date.now(), statePath, ...deps });

    _testOnly_resetRuntimeNowSampler();

    expect(getRuntimeNowSnapshot({ statePath })).toEqual(sampled);
  });

  it('getRuntimeNowSnapshot falls back to the all-null shape when the disk file is corrupt', async () => {
    const statePath = path.join(tmpDir, 'runtime-now.json');
    fs.writeFileSync(statePath, '{not valid json');

    expect(getRuntimeNowSnapshot({ statePath })).toEqual({
      sampledAt: null,
      containers: { running: null, list: null },
      resources: { hostRssMb: null, cpuLoad1m: null, dbSizeMb: null, dataDirMb: null },
      sessions: { active: null, running: null },
      cost: { todayUsd: null, todayTokens: null },
    });
  });
});
