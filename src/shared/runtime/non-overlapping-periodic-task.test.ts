import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNonOverlappingPeriodicTask } from './non-overlapping-periodic-task.js';

describe('createNonOverlappingPeriodicTask', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('does not overlap a slow tick and stop waits for it', async () => {
    let releaseTick!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseTick = resolve;
    });
    let starts = 0;
    let active = 0;
    let maxActive = 0;
    const task = createNonOverlappingPeriodicTask({
      intervalMs: 1_000,
      runImmediately: true,
      tick: async () => {
        starts += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        await blocked;
        active -= 1;
      },
    });

    expect(task.start()).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(starts).toBe(1);
    expect(maxActive).toBe(1);

    const firstStop = task.stop();
    const secondStop = task.stop();
    expect(secondStop).toBe(firstStop);
    let stopped = false;
    void firstStop.then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(starts).toBe(1);
    releaseTick();
    await firstStop;
    expect(stopped).toBe(true);
  });

  it('double start owns one timer and double stop returns one promise', async () => {
    let ticks = 0;
    const task = createNonOverlappingPeriodicTask({
      intervalMs: 1_000,
      runImmediately: false,
      tick: async () => {
        ticks += 1;
      },
    });

    expect(task.start()).toBe(true);
    expect(task.start()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ticks).toBe(1);

    const firstStop = task.stop();
    const secondStop = task.stop();
    expect(secondStop).toBe(firstStop);
    await firstStop;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(ticks).toBe(1);
  });

  it('consumes a rejected tick and keeps the recurring task usable', async () => {
    let ticks = 0;
    const task = createNonOverlappingPeriodicTask({
      intervalMs: 1_000,
      runImmediately: true,
      tick: async () => {
        ticks += 1;
        if (ticks === 1) throw new Error('tick-boom');
      },
    });

    task.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ticks).toBe(2);
    await task.stop();
  });
});
