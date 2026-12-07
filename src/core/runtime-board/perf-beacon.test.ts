import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb } from '../../shared/db/connection.js';
import { resetPerfMetrics, summarizePerf } from '../../shared/runtime-board/perf-metrics.js';
import {
  BEACON_LIMIT_PER_MINUTE,
  MAX_BEACON_BYTES,
  createBeaconLimiter,
  parseBeacon,
  recordBeacon,
} from './perf-beacon.js';
import { resetSnapshotCacheForTests } from './snapshot-cache.js';
import { startRuntimeBoardServer, type RuntimeBoardServer } from './server.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const TOKEN = 'fixed-loopback-token';

describe('parseBeacon', () => {
  const valid = {
    v: 1,
    device: { viewport: 'narrow', touch: true, browser: 'ios-safari', userAgent: 'Mozilla/5.0 raw' },
    timings: { ttfbMs: 120, lcpMs: 900, dataReadyMs: 1500, secret: 5 },
    resources: [
      { path: '/api/runtime-board/sessions/sess-1a2b3c4d5e/conversation?token=abc#x', durationMs: 80, status: 200 },
      { path: 'https://evil.example/api/x', durationMs: 5 },
      { path: '/not-api', durationMs: 5 },
    ],
    pageContent: '<html>private</html>',
  };

  it('keeps only whitelisted fields and cuts query strings before the path is looked at', () => {
    const parsed = parseBeacon(valid);
    expect(parsed).not.toBeNull();
    expect(parsed!.device).toEqual({ viewport: 'narrow', touch: true, browser: 'ios-safari' });
    expect(parsed!.metrics.map((m) => m.name).sort()).toEqual(['dataReady', 'lcp', 'ttfb']);
    expect(parsed!.resources).toEqual([
      { path: '/api/runtime-board/sessions/sess-1a2b3c4d5e/conversation', durationMs: 80, status: 200 },
    ]);
    expect(JSON.stringify(parsed)).not.toMatch(/private|Mozilla|abc/);
  });

  it('rejects a body that is not a version 1 beacon and drops out-of-range numbers', () => {
    expect(parseBeacon(null)).toBeNull();
    expect(parseBeacon({ v: 2 })).toBeNull();
    expect(parseBeacon([])).toBeNull();
    const parsed = parseBeacon({ v: 1, timings: { lcpMs: -5, ttfbMs: 1e12, loadMs: Number.NaN, fcpMs: 50 } });
    expect(parsed!.metrics).toEqual([{ name: 'fcp', durationMs: 50 }]);
    expect(parsed!.device).toEqual({ viewport: 'wide', touch: false, browser: 'other' });
  });

  it('records page metrics by device class and resources by route template', () => {
    resetPerfMetrics();
    recordBeacon(parseBeacon(valid)!, []);
    const summary = summarizePerf(5);
    expect(summary.pages.find((row) => row.name === 'lcp')?.variant).toBe('narrow/touch/ios-safari');
    expect(summary.resources.map((row) => row.name)).toEqual(['/api/runtime-board/sessions/:id/conversation']);
  });
});

describe('beacon limiter', () => {
  it('refuses a client over the per-minute limit and lets it back in the next minute', () => {
    const limiter = createBeaconLimiter(3);
    const t = Date.UTC(2026, 10, 13, 12, 0, 5);
    expect([1, 2, 3, 4].map(() => limiter.allow('a', t))).toEqual([true, true, true, false]);
    expect(limiter.allow('b', t)).toBe(true);
    expect(limiter.allow('a', t + 60_000)).toBe(true);
  });
});

describe('beacon endpoint', () => {
  const servers: RuntimeBoardServer[] = [];
  beforeEach(() => {
    initMigratedTestDb();
    resetSnapshotCacheForTests();
    resetPerfMetrics();
  });
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.close()));
    resetSnapshotCacheForTests();
    closeDb();
  });

  async function start(): Promise<string> {
    const board = await startRuntimeBoardServer({
      host: '127.0.0.1',
      port: 0,
      webDistDir: '/nonexistent',
      loopbackToken: TOKEN,
    });
    servers.push(board);
    return board.url;
  }
  const post = (base: string, body: string, token: string | null = TOKEN) =>
    fetch(`${base}/api/runtime-board/perf/beacon`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { 'x-nanoclaw-loopback-token': token } : {}) },
      body,
    });

  it('needs the loopback token like any other write', async () => {
    const base = await start();
    expect((await post(base, JSON.stringify({ v: 1 }), null)).status).toBe(403);
    expect((await post(base, JSON.stringify({ v: 1 }), 'wrong')).status).toBe(403);
    expect(summarizePerf(5).pages).toEqual([]);
  });

  it('accepts a report, aggregates it and serves the summary to a reader with the token', async () => {
    const base = await start();
    const body = JSON.stringify({
      v: 1,
      device: { viewport: 'wide', touch: false, browser: 'desktop' },
      timings: { dataReadyMs: 700 },
    });
    expect((await post(base, body)).status).toBe(204);
    const summary = await fetch(`${base}/api/runtime-board/perf/summary?minutes=15`, {
      headers: { 'x-nanoclaw-loopback-token': TOKEN },
    });
    expect(summary.status).toBe(200);
    const json = (await summary.json()) as ReturnType<typeof summarizePerf>;
    expect(json.windowMinutes).toBe(15);
    expect(json.pages[0]).toMatchObject({ name: 'dataReady', variant: 'wide/pointer/desktop', count: 1 });
    expect(
      (
        await fetch(`${base}/api/runtime-board/perf/summary?minutes=abc`, {
          headers: { 'x-nanoclaw-loopback-token': TOKEN },
        })
      ).status,
    ).toBe(400);
  });

  it('refuses a body over the size limit and a client over the rate limit', async () => {
    const base = await start();
    const big = JSON.stringify({ v: 1, padding: 'x'.repeat(MAX_BEACON_BYTES) });
    expect((await post(base, big)).status).toBe(413);
    expect((await post(base, 'not json')).status).toBe(400);
    const statuses: number[] = [];
    for (let i = 0; i < BEACON_LIMIT_PER_MINUTE + 3; i++)
      statuses.push((await post(base, JSON.stringify({ v: 1 }))).status);
    expect(statuses.slice(-3)).toEqual([429, 429, 429]);
  });
});
