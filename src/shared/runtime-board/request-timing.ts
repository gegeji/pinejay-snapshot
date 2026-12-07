import { AsyncLocalStorage } from 'node:async_hooks';

export const CACHE_RESULTS = ['fresh', 'stale', 'miss', 'stale-on-error', 'pending'] as const;
export type CacheResult = (typeof CACHE_RESULTS)[number];

const MAX_NAMES = 32;

export interface StageTiming {
  durationMs: number;
  calls: number;
}

export interface RequestTimingScope {
  readonly stages: Map<string, StageTiming>;
  readonly caches: Map<string, CacheResult>;
}

const storage = new AsyncLocalStorage<RequestTimingScope>();

export function createTimingScope(): RequestTimingScope {
  return { stages: new Map(), caches: new Map() };
}

export function runWithTimingScope<T>(scope: RequestTimingScope, fn: () => T): T {
  return storage.run(scope, fn);
}

function tokenName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 48) || '_';
}

function record(scope: RequestTimingScope, name: string, durationMs: number): void {
  const existing = scope.stages.get(name);
  if (existing) {
    existing.durationMs += durationMs;
    existing.calls += 1;
  } else if (scope.stages.size < MAX_NAMES) {
    scope.stages.set(name, { durationMs, calls: 1 });
  }
}

export function timingStage<T>(name: string, fn: () => T): T {
  const scope = storage.getStore();
  if (!scope) return fn();
  const stage = tokenName(name);
  const startedAt = performance.now();
  const done = (): void => record(scope, stage, performance.now() - startedAt);
  let result: T;
  try {
    result = fn();
  } catch (error) {
    done();
    throw error;
  }
  if (result instanceof Promise) {
    return result.finally(done) as T;
  }
  done();
  return result;
}

export function noteCacheResult(name: string, result: CacheResult): void {
  const scope = storage.getStore();
  if (!scope) return;
  const key = tokenName(name);
  const previous = scope.caches.get(key);
  if (previous !== undefined && CACHE_RESULTS.indexOf(previous) >= CACHE_RESULTS.indexOf(result)) return;
  if (previous !== undefined || scope.caches.size < MAX_NAMES) scope.caches.set(key, result);
}
