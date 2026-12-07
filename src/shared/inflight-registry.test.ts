import { describe, expect, it } from 'vitest';

import { drainInFlight, inFlightSize, trackInFlight } from './inflight-registry.js';

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('inflight-registry', () => {
  it('drainInFlight resolves immediately when nothing is in flight', async () => {
    const r = await drainInFlight(1000);
    expect(r).toEqual({ drained: true, remaining: 0 });
  });

  it('tracks promises and drains after they all settle', async () => {
    const a = deferred();
    const b = deferred();
    trackInFlight(a.promise);
    trackInFlight(b.promise);
    expect(inFlightSize()).toBe(2);
    a.resolve();
    b.resolve();
    const r = await drainInFlight(1000);
    expect(r.drained).toBe(true);
    expect(r.remaining).toBe(0);
    expect(inFlightSize()).toBe(0);
  });

  it('settled promises (including rejections) are removed from the set', async () => {
    trackInFlight(Promise.reject(new Error('x')).catch(() => undefined));
    await Promise.resolve();
    await Promise.resolve();
    const r = await drainInFlight(1000);
    expect(r.drained).toBe(true);
  });

  it('also waits for work registered while an earlier drain snapshot is settling', async () => {
    const first = deferred();
    const later = deferred();
    trackInFlight(first.promise);

    const draining = drainInFlight(1000);
    trackInFlight(later.promise);
    first.resolve();
    await Promise.resolve();

    let finished = false;
    void draining.then(() => {
      finished = true;
    });
    await Promise.resolve();
    expect(finished).toBe(false);

    later.resolve();
    await expect(draining).resolves.toEqual({ drained: true, remaining: 0 });
  });

  it('drainInFlight is bounded: a never-resolving promise resolves at the timeout', async () => {
    const stuck = deferred();
    trackInFlight(stuck.promise);
    const start = Date.now();
    const r = await drainInFlight(60);
    const elapsed = Date.now() - start;
    expect(r.drained).toBe(false);
    expect(r.remaining).toBeGreaterThanOrEqual(1);
    expect(elapsed).toBeLessThan(1000);
    stuck.resolve();
    await drainInFlight(1000);
  });
});
