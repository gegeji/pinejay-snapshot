import { log } from '../log.js';
import { noteCacheResult } from '../runtime-board/request-timing.js';

export interface CacheEntry<T> {
  at: number;
  value: T;
}

export interface CacheStore<T> {
  read(): Promise<CacheEntry<T> | null>;
  write(entry: CacheEntry<T>): Promise<void>;
}

export interface SwrCacheParams<T> {
  key: string;
  freshMs: number;
  usableStaleMs?: number;
  maxWaitMs?: number;
  read: () => Promise<T>;
  store?: CacheStore<T>;
  now?: number;
  label?: string;
  keepOnErrorMs?: number;
  retryAfterFailureMs?: number;
}

export type SwrResult<T> =
  | { status: 'fresh' | 'stale' | 'miss' | 'stale-on-error'; value: T; at: number }
  | { status: 'pending'; value?: undefined };

const DEFAULT_RETRY_AFTER_FAILURE_MS = 30_000;
const TIMED_OUT = Symbol('timed out');

const inflight = new Map<string, Promise<CacheEntry<unknown>>>();
const memory = new Map<string, CacheEntry<unknown>>();
const failedAt = new Map<string, number>();

function memoryStore<T>(key: string): CacheStore<T> {
  return {
    read: async () => (memory.get(key) as CacheEntry<T> | undefined) ?? null,
    write: async (entry) => {
      memory.set(key, entry);
    },
  };
}

function startRefresh<T>(
  params: SwrCacheParams<T>,
  store: CacheStore<T>,
  now: number,
): { job: Promise<CacheEntry<T>>; started: boolean } {
  const running = inflight.get(params.key);
  if (running) return { job: running as Promise<CacheEntry<T>>, started: false };
  const job = (async (): Promise<CacheEntry<T>> => {
    const entry = { at: now, value: await params.read() };
    try {
      await store.write(entry);
      // eslint-disable-next-line no-catch-all/no-catch-all
    } catch (error) {
      log.warn('Cache copy not stored', {
        label: params.label,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return entry;
  })();
  inflight.set(params.key, job);
  job.then(
    () => {
      if (inflight.get(params.key) === job) inflight.delete(params.key);
      failedAt.delete(params.key);
    },
    () => {
      if (inflight.get(params.key) === job) inflight.delete(params.key);
      failedAt.set(params.key, now);
    },
  );
  return { job: job as Promise<CacheEntry<T>>, started: true };
}

function withDeadline<V>(job: Promise<V>, ms: number | undefined): Promise<V | typeof TIMED_OUT> {
  if (ms === undefined) return job;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(TIMED_OUT), ms);
    job.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function warnWhenBackgroundFails(params: Pick<SwrCacheParams<unknown>, 'key' | 'label'>, job: Promise<unknown>): void {
  job.catch((error: unknown) => {
    log.warn('Background cache refresh failed', {
      label: params.label ?? params.key,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

export async function swrCache<T>(params: SwrCacheParams<T>): Promise<SwrResult<T>> {
  const now = params.now ?? Date.now();
  const store = params.store ?? memoryStore<T>(params.key);
  const report = (result: SwrResult<T>): SwrResult<T> => {
    if (params.label) noteCacheResult(params.label, result.status);
    return result;
  };

  const entry: CacheEntry<T> | null = await store.read().catch(() => null);
  const age = entry ? now - entry.at : Number.POSITIVE_INFINITY;
  if (entry && age < params.freshMs) return report({ status: 'fresh', value: entry.value, at: entry.at });

  if (entry && age < params.freshMs + (params.usableStaleMs ?? 0)) {
    const failed = failedAt.get(params.key);
    const retryAfter = params.retryAfterFailureMs ?? DEFAULT_RETRY_AFTER_FAILURE_MS;
    if (failed === undefined || now - failed >= retryAfter) {
      const refresh = startRefresh(params, store, now);
      if (refresh.started) warnWhenBackgroundFails(params, refresh.job);
    }
    return report({ status: 'stale', value: entry.value, at: entry.at });
  }

  const keep = params.keepOnErrorMs ?? Number.POSITIVE_INFINITY;
  const keepable = entry !== null && keep >= 0 && age <= keep ? entry : null;
  const { job, started } = startRefresh(params, store, now);
  let result: CacheEntry<T> | typeof TIMED_OUT;
  try {
    result = await withDeadline(job, params.maxWaitMs);
  } catch (error) {
    if (keepable) return report({ status: 'stale-on-error', value: keepable.value, at: keepable.at });
    if (params.label) noteCacheResult(params.label, 'miss');
    throw error;
  }
  if (result === TIMED_OUT) {
    if (started) warnWhenBackgroundFails(params, job);
    if (keepable) return report({ status: 'stale-on-error', value: keepable.value, at: keepable.at });
    return report({ status: 'pending' });
  }
  return report({ status: started && entry ? 'stale' : 'miss', value: result.value, at: result.at });
}

export function resetSwrCache(): void {
  inflight.clear();
  memory.clear();
  failedAt.clear();
}
