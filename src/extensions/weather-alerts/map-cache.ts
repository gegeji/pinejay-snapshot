import { ProductError } from '../../shared/i18n/product-errors.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { swrCache, type CacheEntry, type CacheStore } from '../../shared/util/swr-cache.js';
import { weatherMapRuntime } from './map-runtime.js';

export const GEOGRAPHY_TTL_MS = 30 * 24 * 60 * 60_000;
export const GEOGRAPHY_USABLE_STALE_MS = 180 * 24 * 60 * 60_000;
export const CURRENT_WEATHER_TTL_MS = 15 * 60_000;
export const weatherMapCacheRoot = (): string => {
  const root = weatherMapRuntime().cacheRoot;
  if (!root) throw new ProductError('weather_map_cache_missing', {});
  return path.join(root, 'weather-maps');
};
export const weatherCacheKey = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

export class WeatherDataPendingError extends Error {
  constructor(label: string) {
    super(`Weather data is still loading: ${label}`);
    this.name = 'WeatherDataPendingError';
  }
}

export interface WeatherReadBudget {
  serveStale?: boolean;
  maxWaitMs?: number;
  refreshAheadMs?: number;
}

export interface CachedWeatherOptions {
  root?: string;
  now?: number;
  staleOnError?: boolean;
  maxStaleMs?: number;
  usableStaleMs?: number;
  maxWaitMs?: number;
  refreshAheadMs?: number;
}

function fileStore<T>(root: string, file: string): CacheStore<T> {
  return {
    async read() {
      try {
        const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<CacheEntry<T>> | null;
        return parsed && typeof parsed.at === 'number' && Number.isFinite(parsed.at)
          ? { at: parsed.at, value: parsed.value as T }
          : null;
        // eslint-disable-next-line no-catch-all/no-catch-all
      } catch {
        return null;
      }
    },
    async write(entry) {
      await fs.mkdir(root, { recursive: true });
      const temp = `${file}.${randomUUID()}.tmp`;
      await fs.writeFile(temp, JSON.stringify(entry));
      await fs.rename(temp, file);
    },
  };
}

export async function cachedWeatherData<T>(
  key: string,
  ttlMs: number,
  fetchValue: () => Promise<T>,
  options: CachedWeatherOptions = {},
): Promise<T> {
  const root = options.root ?? weatherMapCacheRoot();
  const file = path.join(root, `${weatherCacheKey(key)}.json`);
  const label = key.split(':')[0];
  const result = await swrCache<T>({
    key: file,
    freshMs: ttlMs - (options.refreshAheadMs ?? 0),
    usableStaleMs: options.usableStaleMs,
    maxWaitMs: options.maxWaitMs,
    read: fetchValue,
    store: fileStore<T>(root, file),
    now: options.now,
    label,
    keepOnErrorMs: options.staleOnError ? Number.POSITIVE_INFINITY : (options.maxStaleMs ?? -1),
  });
  if (result.status === 'pending') throw new WeatherDataPendingError(label);
  return result.value;
}
