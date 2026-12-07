import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/apiFetch.js';
import { usePolling } from './usePolling.js';
import type { RuntimeEventSeverity } from '../../../src/shared/contracts/shared/runtime-event-kinds';
import type { EventView, EventsResponse } from '../types-events.js';

const DEFAULT_ENDPOINT = '/api/runtime-board/events';
const DEFAULT_POLL_MS = 5000;
const DEFAULT_LIMIT = 200;

export interface UseEventsOptions {
  severities?: RuntimeEventSeverity[];
  kinds?: string[];
  sessionId?: string;
  agentGroupId?: string;
  taskId?: string;
  since?: string;
  before?: string;
  limit?: number;
  includeTotal?: boolean;
  pollMs?: number;
  enabled?: boolean;
  endpoint?: string;
  keepWhileRefetching?: boolean;
}

export interface UseEventsResult {
  data: EventView[];
  hasMore: boolean;
  hasLoaded: boolean;
  total: number | null;
  nextSince: string | null;
  loading: boolean;
  error: Error | null;
  refresh: () => Promise<void>;
  loadMore: () => Promise<void>;
}

function buildQueryString(opts: UseEventsOptions): string {
  const params = new URLSearchParams();
  if (opts.severities && opts.severities.length > 0) {
    params.set('severities', opts.severities.join(','));
  }
  if (opts.kinds && opts.kinds.length > 0) {
    params.set('kinds', opts.kinds.join(','));
  }
  if (opts.sessionId) params.set('sessionId', opts.sessionId);
  if (opts.agentGroupId) params.set('agentGroupId', opts.agentGroupId);
  if (opts.taskId) params.set('taskId', opts.taskId);
  if (opts.since) params.set('since', opts.since);
  if (opts.before) params.set('before', opts.before);
  params.set('limit', String(opts.limit ?? DEFAULT_LIMIT));
  if (opts.includeTotal) params.set('count', '1');
  return params.toString();
}

export function useEvents(options: UseEventsOptions = {}): UseEventsResult {
  const {
    pollMs = DEFAULT_POLL_MS,
    endpoint = DEFAULT_ENDPOINT,
    enabled = true,
    keepWhileRefetching = false,
  } = options;
  const [data, setData] = useState<EventView[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [total, setTotal] = useState<number | null>(null);
  const [nextSince, setNextSince] = useState<string | null>(null);
  const [nextBeforeId, setNextBeforeId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const loadedHistoryRef = useRef(false);

  const queryString = buildQueryString(options);

  const fetchOnce = useCallback(async () => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const url = `${endpoint}?${queryString}`;
      const res = await apiFetch(url, { signal: controller.signal });
      if (!res.ok) {
        throw new Error(`events HTTP ${res.status}`);
      }
      const json = (await res.json()) as EventsResponse;
      setData((current) =>
        loadedHistoryRef.current
          ? [...json.events, ...current.filter((item) => !json.events.some((fresh) => fresh.id === item.id))]
          : json.events,
      );
      if (!loadedHistoryRef.current) {
        setHasMore(json.hasMore);
        setNextSince(json.nextSince);
        setNextBeforeId(json.nextBeforeId ?? null);
      }
      setTotal(typeof json.total === 'number' ? json.total : null);
      setHasLoaded(true);
      setError(null);
    } catch (err) {
      if ((err as { name?: string }).name === 'AbortError') return;
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      if (abortRef.current === controller) {
        setLoading(false);
      }
    }
  }, [enabled, endpoint, queryString]);

  const refresh = useCallback(async () => {
    setLoading(true);
    await fetchOnce();
  }, [fetchOnce]);

  const loadMore = useCallback(async () => {
    if (!nextSince || loading) return;
    setLoading(true);
    try {
      const params = new URLSearchParams(queryString);
      params.delete('since');
      params.set('before', nextSince);
      if (nextBeforeId) params.set('beforeId', nextBeforeId);
      const res = await apiFetch(`${endpoint}?${params.toString()}`);
      if (!res.ok) throw new Error(`events HTTP ${res.status}`);
      const json = (await res.json()) as EventsResponse;
      loadedHistoryRef.current = true;
      setData((current) => [
        ...current,
        ...json.events.filter((event) => !current.some((item) => item.id === event.id)),
      ]);
      setHasMore(json.hasMore);
      setNextSince(json.nextSince);
      setNextBeforeId(json.nextBeforeId ?? null);
      setHasLoaded(true);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setLoading(false);
    }
  }, [endpoint, loading, nextSince, nextBeforeId, queryString]);

  useEffect(() => {
    loadedHistoryRef.current = false;
    if (!keepWhileRefetching) {
      setData([]);
      setHasLoaded(false);
      setTotal(null);
    }
    void fetchOnce();
    return () => abortRef.current?.abort();
  }, [fetchOnce, keepWhileRefetching]);
  usePolling(() => void fetchOnce(), pollMs, { enabled });

  return { data, hasMore, hasLoaded, total, nextSince, loading, error, refresh, loadMore };
}
