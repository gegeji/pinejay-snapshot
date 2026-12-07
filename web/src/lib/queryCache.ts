import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';

import { useDocumentVisible } from '../hooks/useDocumentVisible.js';
import { useResume } from '../hooks/useResume.js';
import { onSnapshotOwnerChange, readSnapshot, writeSnapshot } from './snapshotStorage.js';

export type QueryStatus = 'idle' | 'loading' | 'refreshing' | 'error';

export interface QueryState<T> {
  data: T | null;
  dataAt: number | null;
  fromSnapshot: boolean;
  status: QueryStatus;
  error: Error | null;
  stale: boolean;
  generation: number;
}

export interface QueryPersist<T> {
  version: number;
  revive?: (stored: unknown) => T | null;
  minIntervalMs?: number;
}

export type QueryFetcher<T> = (signal: AbortSignal) => Promise<T>;

const DEFAULT_PERSIST_INTERVAL_MS = 30_000;

interface Entry {
  key: string;
  state: QueryState<unknown>;
  listeners: Set<() => void>;
  fetchers: Set<QueryFetcher<unknown>>;
  persist: QueryPersist<unknown> | null;
  pollRequests: Map<symbol, number>;
  timer: number | null;
  inFlight: Promise<void> | null;
  rereadAfter: boolean;
  freshBurst: boolean;
  abort: AbortController | null;
  restoreStarted: boolean;
  lastPersistAt: number;
}

const entries = new Map<string, Entry>();

const LOADING: QueryState<never> = {
  data: null,
  dataAt: null,
  fromSnapshot: false,
  status: 'loading',
  error: null,
  stale: false,
  generation: 0,
};
const DISABLED: QueryState<never> = { ...LOADING, status: 'idle' };

function publish(entry: Entry, patch: Partial<QueryState<unknown>>): void {
  entry.state = { ...entry.state, ...patch };
  for (const listener of [...entry.listeners]) listener();
}

function normalizeError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function isAbort(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === 'AbortError';
}

function restoreFromSnapshot(entry: Entry): void {
  const persist = entry.persist;
  if (!persist || entry.restoreStarted) return;
  entry.restoreStarted = true;
  void readSnapshot(entry.key, persist.version).then((stored) => {
    if (!stored || entries.get(entry.key) !== entry || entry.state.dataAt !== null) return;
    let value: unknown;
    try {
      value = persist.revive ? persist.revive(stored.value) : stored.value;
    } catch {
      return;
    }
    if (value === null || value === undefined) return;
    publish(entry, {
      data: value,
      dataAt: stored.savedAt,
      fromSnapshot: true,
      status: entry.state.status === 'loading' && entry.inFlight ? 'refreshing' : entry.state.status,
    });
  });
}

function persistResult(entry: Entry, value: unknown): void {
  const persist = entry.persist;
  if (!persist) return;
  const now = Date.now();
  if (now - entry.lastPersistAt < (persist.minIntervalMs ?? DEFAULT_PERSIST_INTERVAL_MS)) return;
  entry.lastPersistAt = now;
  void writeSnapshot(entry.key, persist.version, value, now).then((outcome) => {
    if (outcome === 'no-owner') entry.lastPersistAt = 0;
  });
}

function latestFetcher(entry: Entry): QueryFetcher<unknown> | null {
  let last: QueryFetcher<unknown> | null = null;
  for (const fetcher of entry.fetchers) last = fetcher;
  return last;
}

export function fetchQuery(key: string): Promise<void> {
  const entry = entries.get(key);
  if (!entry) return Promise.resolve();
  return fetchEntry(entry);
}

function fetchEntry(entry: Entry): Promise<void> {
  if (entry.inFlight) return entry.inFlight;
  const fetcher = latestFetcher(entry);
  if (!fetcher) return Promise.resolve();

  const controller = new AbortController();
  entry.abort = controller;
  publish(entry, { status: entry.state.data !== null ? 'refreshing' : 'loading' });
  const run = (async () => {
    try {
      const value = await fetcher(controller.signal);
      if (entries.get(entry.key) !== entry || controller.signal.aborted) return;
      publish(entry, {
        data: value,
        dataAt: Date.now(),
        fromSnapshot: false,
        status: 'idle',
        error: null,
        stale: false,
        generation: entry.state.generation + 1,
      });
      persistResult(entry, value);
    } catch (err) {
      if (isAbort(err) || entries.get(entry.key) !== entry) return;
      publish(entry, { error: normalizeError(err), status: 'error' });
    } finally {
      if (entry.abort === controller) entry.abort = null;
      entry.inFlight = null;
    }
  })();
  entry.inFlight = run;
  void run.then(() => {
    if (!entry.rereadAfter) return;
    entry.rereadAfter = false;
    if (entry.listeners.size > 0 && entries.get(entry.key) === entry) void fetchEntry(entry);
  });
  return run;
}

export function requestFreshQuery(key: string): Promise<void> {
  const entry = entries.get(key);
  if (!entry) return Promise.resolve();
  const running = entry.inFlight;
  if (!running) {
    entry.freshBurst = true;
    queueMicrotask(() => {
      entry.freshBurst = false;
    });
    return fetchEntry(entry);
  }
  if (entry.freshBurst) return running;
  entry.rereadAfter = true;
  return running.then(() => entry.inFlight ?? undefined);
}

export function requestFreshQueries(prefix: string): Promise<void> {
  const reads = [...entries.keys()].filter((key) => key.startsWith(prefix)).map((key) => requestFreshQuery(key));
  return Promise.all(reads).then(() => undefined);
}

export function markQueryStale(key: string): void {
  const entry = entries.get(key);
  if (!entry) return;
  publish(entry, { stale: true });
  if (entry.listeners.size > 0 && typeof document !== 'undefined' && document.visibilityState !== 'hidden') {
    void requestFreshQuery(key);
  }
}

export function peekQuery<T>(key: string): QueryState<T> | null {
  return (entries.get(key)?.state as QueryState<T> | undefined) ?? null;
}

function retime(entry: Entry): void {
  if (entry.timer !== null) {
    window.clearInterval(entry.timer);
    entry.timer = null;
  }
  const positive = [...entry.pollRequests.values()].filter((ms) => ms > 0);
  if (positive.length === 0) return;
  entry.timer = window.setInterval(() => void fetchEntry(entry), Math.min(...positive));
}

function entryFor(key: string): Entry {
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      key,
      state: LOADING,
      listeners: new Set(),
      fetchers: new Set(),
      persist: null,
      pollRequests: new Map(),
      timer: null,
      inFlight: null,
      rereadAfter: false,
      freshBurst: false,
      abort: null,
      restoreStarted: false,
      lastPersistAt: 0,
    };
    entries.set(key, entry);
  }
  return entry;
}

function dropEntry(entry: Entry): void {
  if (entry.timer !== null) window.clearInterval(entry.timer);
  entry.timer = null;
  entry.abort?.abort();
  entry.abort = null;
  entry.inFlight = null;
  entry.rereadAfter = false;
  if (entries.get(entry.key) === entry) entries.delete(entry.key);
}

onSnapshotOwnerChange(() => {
  for (const entry of entries.values()) {
    if (entry.state.fromSnapshot) publish(entry, { data: null, dataAt: null, fromSnapshot: false });
  }
});

export interface UseQueryOptions<T> {
  enabled?: boolean;
  pollMs?: number;
  persist?: QueryPersist<T>;
  refetchOnShow?: boolean;
}

export interface UseQueryResult<T> extends QueryState<T> {
  refresh: () => Promise<void>;
}

export function useQueries<T>(
  keys: readonly string[],
  fetcher: (key: string, signal: AbortSignal) => Promise<T>,
  options: UseQueryOptions<T> = {},
): { states: readonly QueryState<T>[]; refresh: () => Promise<void> } {
  const { enabled = true, pollMs = 0, persist, refetchOnShow = true } = options;
  const joined = enabled ? keys.join('\n') : '';
  const activeKeys = useMemo(() => (joined === '' ? [] : joined.split('\n')), [joined]);
  const visible = useDocumentVisible();
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const persistRef = useRef(persist);
  persistRef.current = persist;
  const idRef = useRef<symbol | null>(null);
  if (idRef.current === null) idRef.current = Symbol('query-subscriber');
  const id = idRef.current;

  const subscribe = useCallback(
    (onChange: () => void) => {
      const undo = activeKeys.map((key) => {
        const entry = entryFor(key);
        const run: QueryFetcher<unknown> = (signal) => fetcherRef.current(key, signal);
        entry.fetchers.add(run);
        entry.listeners.add(onChange);
        if (persistRef.current) {
          entry.persist = persistRef.current as QueryPersist<unknown>;
          restoreFromSnapshot(entry);
        }
        return () => {
          entry.listeners.delete(onChange);
          entry.fetchers.delete(run);
          if (entry.listeners.size === 0) dropEntry(entry);
        };
      });
      return () => undo.forEach((fn) => fn());
    },
    [activeKeys],
  );

  const cache = useRef<{ keys: readonly string[]; states: readonly QueryState<T>[] } | null>(null);
  const getStates = useCallback((): readonly QueryState<T>[] => {
    const next = activeKeys.map((key) => (entries.get(key)?.state ?? (enabled ? LOADING : DISABLED)) as QueryState<T>);
    const prev = cache.current;
    if (prev && prev.keys === activeKeys && prev.states.every((state, i) => state === next[i])) return prev.states;
    cache.current = { keys: activeKeys, states: next };
    return next;
  }, [activeKeys, enabled]);
  const states = useSyncExternalStore(subscribe, getStates, getStates);

  const seenKeys = useRef<ReadonlySet<string>>(new Set());
  const wasVisible = useRef<boolean | null>(null);
  useEffect(() => {
    const live = activeKeys.map((key) => entries.get(key)).filter((entry): entry is Entry => entry !== undefined);
    const flipped = wasVisible.current !== visible;
    for (const entry of live) {
      entry.pollRequests.set(id, visible ? pollMs : 0);
      retime(entry);
      const untouched = entry.state.data === null && entry.state.error === null && entry.inFlight === null;
      const unconfirmed = entry.state.fromSnapshot && entry.inFlight === null;
      const due = untouched || unconfirmed || (refetchOnShow && (!seenKeys.current.has(entry.key) || flipped));
      if ((visible && due) || untouched) void fetchEntry(entry);
    }
    seenKeys.current = new Set(activeKeys);
    wasVisible.current = visible;
    return () => {
      for (const entry of live) {
        entry.pollRequests.delete(id);
        retime(entry);
      }
    };
  }, [activeKeys, id, pollMs, visible, refetchOnShow]);

  useResume(
    (reason) => {
      if (reason !== 'visible') for (const key of activeKeys) void requestFreshQuery(key);
    },
    activeKeys.length > 0 && refetchOnShow,
  );

  const refresh = useCallback(
    () => Promise.all(activeKeys.map((key) => fetchQuery(key))).then(() => undefined),
    [activeKeys],
  );
  return { states, refresh };
}

export function useQuery<T>(
  key: string | null,
  fetcher: QueryFetcher<T>,
  options: UseQueryOptions<T> = {},
): UseQueryResult<T> {
  const keys = useMemo(() => (key === null ? [] : [key]), [key]);
  const { states, refresh } = useQueries<T>(keys, (_key, signal) => fetcher(signal), options);
  return { ...(states[0] ?? (DISABLED as QueryState<T>)), refresh };
}

export function __resetQueryCacheForTest(): void {
  for (const entry of [...entries.values()]) dropEntry(entry);
  entries.clear();
}
