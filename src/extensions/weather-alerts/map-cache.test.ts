import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cachedWeatherData, WeatherDataPendingError, weatherCacheKey } from './map-cache.js';
const roots: string[] = [];
async function root() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'weather-cache-test-'));
  roots.push(dir);
  return dir;
}
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(roots.splice(0).map((r) => fs.rm(r, { recursive: true, force: true })));
});
describe('weather source caching', () => {
  it('coalesces simultaneous source reads and persists across callers', async () => {
    const cacheRoot = await root();
    const source = vi.fn(async () => ({ value: 42 }));
    const results = await Promise.all([
      cachedWeatherData('same', 1000, source, { root: cacheRoot, now: 100 }),
      cachedWeatherData('same', 1000, source, { root: cacheRoot, now: 100 }),
    ]);
    expect(source).toHaveBeenCalledTimes(1);
    expect(results[1]).toEqual({ value: 42 });
    await cachedWeatherData('same', 1000, source, { root: cacheRoot, now: 900 });
    expect(source).toHaveBeenCalledTimes(1);
  });
  it('refreshes after TTL and preserves trusted data only with explicit outage fallback', async () => {
    const cacheRoot = await root();
    await cachedWeatherData('geo', 100, async () => ({ name: '丹灶镇' }), { root: cacheRoot, now: 100 });
    expect(
      await cachedWeatherData(
        'geo',
        100,
        async () => {
          throw new Error('offline');
        },
        { root: cacheRoot, now: 300, staleOnError: true },
      ),
    ).toEqual({ name: '丹灶镇' });
    await expect(
      cachedWeatherData(
        'geo',
        100,
        async () => {
          throw new Error('offline');
        },
        { root: cacheRoot, now: 300 },
      ),
    ).rejects.toThrow('offline');
  });
  it('includes visible time and data in image identity', () => {
    expect(weatherCacheKey({ time: '08:00', temperature: 25 })).not.toBe(
      weatherCacheKey({ time: '08:15', temperature: 25 }),
    );
    expect(weatherCacheKey({ time: '08:00', temperature: 25 })).not.toBe(
      weatherCacheKey({ time: '08:00', temperature: 26 }),
    );
  });

  it('reads a cache file written in the earlier format', async () => {
    const cacheRoot = await root();
    await fs.writeFile(
      path.join(cacheRoot, `${weatherCacheKey('old-format')}.json`),
      JSON.stringify({ at: 100, value: { name: '丹灶镇' } }),
    );
    const source = vi.fn(async () => ({ name: 'unused' }));
    expect(await cachedWeatherData('old-format', 1000, source, { root: cacheRoot, now: 500 })).toEqual({
      name: '丹灶镇',
    });
    expect(source).not.toHaveBeenCalled();
  });

  it('writes the format it reads, so a refreshed copy is readable by the earlier code', async () => {
    const cacheRoot = await root();
    await cachedWeatherData('format', 1000, async () => ({ v: 1 }), { root: cacheRoot, now: 700 });
    const file = path.join(cacheRoot, `${weatherCacheKey('format')}.json`);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ at: 700, value: { v: 1 } });
  });

  it('returns a copy within the usable stale time at once and renews the file in the background', async () => {
    const cacheRoot = await root();
    await cachedWeatherData('swr', 100, async () => 'first', { root: cacheRoot, now: 0 });
    let finish!: (value: string) => void;
    const source = vi.fn(() => new Promise<string>((resolve) => (finish = resolve)));
    expect(await cachedWeatherData('swr', 100, source, { root: cacheRoot, now: 500, usableStaleMs: 1000 })).toBe(
      'first',
    );
    expect(source).toHaveBeenCalledTimes(1);
    finish('second');
    await vi.waitFor(async () =>
      expect(await cachedWeatherData('swr', 100, source, { root: cacheRoot, now: 520 })).toBe('second'),
    );
    expect(source).toHaveBeenCalledTimes(1);
  });

  it('throws a pending error when nothing is cached and the read outlasts the wait limit', async () => {
    const cacheRoot = await root();
    await expect(
      cachedWeatherData('slow', 100, () => new Promise<string>(() => undefined), {
        root: cacheRoot,
        now: 0,
        maxWaitMs: 30,
      }),
    ).rejects.toBeInstanceOf(WeatherDataPendingError);
  });

  it('counts a copy as expired shortly before its TTL when asked to refresh ahead', async () => {
    const cacheRoot = await root();
    const source = vi.fn(async () => 'v');
    await cachedWeatherData('ahead', 1000, source, { root: cacheRoot, now: 0 });
    await cachedWeatherData('ahead', 1000, source, { root: cacheRoot, now: 800 });
    expect(source).toHaveBeenCalledTimes(1);
    await cachedWeatherData('ahead', 1000, source, { root: cacheRoot, now: 800, refreshAheadMs: 300 });
    expect(source).toHaveBeenCalledTimes(2);
  });

  it('does not serve an expired copy to a caller that did not ask for it', async () => {
    const cacheRoot = await root();
    await cachedWeatherData('strict', 100, async () => 'first', { root: cacheRoot, now: 0 });
    expect(await cachedWeatherData('strict', 100, async () => 'second', { root: cacheRoot, now: 500 })).toBe('second');
  });
});
