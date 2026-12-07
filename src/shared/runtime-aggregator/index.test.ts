import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { startAggregator, stopAggregator } from './index.js';

describe('startAggregator / stopAggregator lifecycle', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(async () => {
    await stopAggregator();
    vi.useRealTimers();
  });

  it('runs an immediate tick on start, then ticks every interval', async () => {
    let ticks = 0;
    startAggregator({
      tickIntervalMs: 60_000,
      _testHooks: {
        onTick: () => {
          ticks++;
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(ticks).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ticks).toBe(2);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ticks).toBe(4);
  });

  it('stop halts further ticks', async () => {
    let ticks = 0;
    startAggregator({
      tickIntervalMs: 60_000,
      _testHooks: {
        onTick: () => {
          ticks++;
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    await stopAggregator();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(ticks).toBe(1);
  });

  it('idempotent: calling startAggregator twice does not double-schedule', async () => {
    let ticks = 0;
    startAggregator({
      tickIntervalMs: 60_000,
      _testHooks: {
        onTick: () => {
          ticks++;
        },
      },
    });
    startAggregator({
      tickIntervalMs: 60_000,
      _testHooks: {
        onTick: () => {
          ticks++;
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(ticks).toBe(1);
  });
});
