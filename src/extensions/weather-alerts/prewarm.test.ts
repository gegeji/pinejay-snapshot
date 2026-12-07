import { describe, expect, it, vi } from 'vitest';

import { PLACES_PER_TICK, REFRESH_AHEAD_MS, TICK_BUDGET_MS, createWeatherPrewarm } from './prewarm.js';
import type { Resolved } from './place-resolver.js';
import type { WeatherMapPlace } from './map-types.js';

function place(id: string): WeatherMapPlace {
  return { id, name: id, fullName: id, latitude: 1, longitude: 2, focus: true, source: 'test' };
}
const resolved = (ids: string[]): Resolved[] =>
  ids.map((id) => ({
    area: {} as never,
    focus: place(id),
    towns: [{ ...place(`${id}-town`), focus: false }],
  }));

function setup(ids: string[], extra: Parameters<typeof createWeatherPrewarm>[0] = {}) {
  const current = vi.fn(async () => new Map());
  const hourly = vi.fn(async () => ({ hours: [], places: {} }));
  const run = createWeatherPrewarm({
    resolve: async () => resolved(ids),
    current: current as never,
    hourly: hourly as never,
    ...extra,
  });
  return { run, current, hourly };
}

describe('weather refresh job', () => {
  it('reads again what is about to expire, through the same readers as the panel', async () => {
    const { run, current, hourly } = setup(['A', 'B']);
    await run({ now: new Date(), rehearsal: false });
    expect(current).toHaveBeenCalledTimes(1);
    expect((current.mock.calls[0] as unknown[])[0]).toEqual([
      expect.objectContaining({ id: 'A' }),
      expect.objectContaining({ id: 'B' }),
    ]);
    expect(hourly).toHaveBeenCalledTimes(2);
    const [places, options] = hourly.mock.calls[0] as unknown as [WeatherMapPlace[], Record<string, unknown>];
    expect(places.map((p) => p.id)).toEqual(['A', 'A-town']);
    expect(options.refreshAheadMs).toBe(REFRESH_AHEAD_MS);
    expect(options.serveStale).toBeUndefined();
    expect(options.maxWaitMs).toBeUndefined();
  });

  it('does nothing in a rehearsal, which would call the real weather services', async () => {
    const resolve = vi.fn(async () => resolved(['A']));
    const { run, current, hourly } = setup(['A'], { resolve });
    await run({ now: new Date(), rehearsal: true });
    expect(resolve).not.toHaveBeenCalled();
    expect(current).not.toHaveBeenCalled();
    expect(hourly).not.toHaveBeenCalled();
  });

  it('reads places one after the other, a few per tick, taking turns', async () => {
    const ids = ['A', 'B', 'C', 'D', 'E', 'F'];
    let active = 0;
    let peak = 0;
    const hourly = vi.fn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return { hours: [], places: {} };
    });
    const { run } = setup(ids, { hourly: hourly as never });
    await run({ now: new Date() });
    await run({ now: new Date() });
    expect(peak).toBe(1);
    const asked = hourly.mock.calls.map((call) => (call as unknown as [WeatherMapPlace[]])[0][0].id);
    expect(asked).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'A', 'B'].slice(0, PLACES_PER_TICK * 2));
  });

  it('stops a tick that has used its time and carries on from there next tick', async () => {
    let clock = 0;
    const hourly = vi.fn(async () => {
      clock += TICK_BUDGET_MS / 2 + 1;
      return { hours: [], places: {} };
    });
    const { run } = setup(['A', 'B', 'C', 'D'], { hourly: hourly as never, now: () => clock });
    await run({ now: new Date() });
    expect(hourly).toHaveBeenCalledTimes(2);
  });

  it('continues after the last place tried when the budget ends a tick early', async () => {
    let clock = 0;
    const hourly = vi.fn(async () => {
      clock += TICK_BUDGET_MS / 2 + 1;
      return { hours: [], places: {} };
    });
    const { run } = setup(['A', 'B', 'C', 'D'], { hourly: hourly as never, now: () => clock });
    await run({ now: new Date() });
    await run({ now: new Date() });
    const asked = hourly.mock.calls.map((call) => (call as unknown as [WeatherMapPlace[]])[0][0].id);
    expect(asked).toEqual(['A', 'B', 'C', 'D']);
  });

  it('survives a source that cannot be read and does not start a second run while one is going', async () => {
    let release!: () => void;
    const current = vi.fn(
      () =>
        new Promise<Map<string, never>>((resolve) => {
          release = () => resolve(new Map<string, never>());
        }),
    );
    const hourly = vi.fn(async () => {
      throw new Error('down');
    });
    const { run } = setup(['A'], { current: current as never, hourly: hourly as never });
    const first = run({ now: new Date() });
    await vi.waitFor(() => expect(current).toHaveBeenCalledTimes(1));
    await run({ now: new Date() });
    expect(current).toHaveBeenCalledTimes(1);
    release();
    await expect(first).resolves.toBeUndefined();
    expect(hourly).toHaveBeenCalledTimes(1);
    const next = run({ now: new Date() });
    await vi.waitFor(() => expect(current).toHaveBeenCalledTimes(2));
    release();
    await next;
  });
});
