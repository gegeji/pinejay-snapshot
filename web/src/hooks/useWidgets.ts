import { httpError, requestFailure } from '../lib/apiError';
import { type ProductFailure } from '../../../src/shared/i18n/product-errors';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/apiFetch.js';
import { useRealtimeSignal } from './useRealtimeSignal.js';

export interface GalleryWidget {
  id: string;
  title: string | null;
  description: string | null;
  createdAt: number;
  status: 'draft' | 'published';
  createdByAgentGroup: string;
  createdBySession: string | null;
  origin: string;
  artifactKind: string | null;
}

export interface WidgetCounts {
  total: number;
  byAgentGroup: Record<string, number>;
  names: Record<string, string>;
}

interface WidgetsResponse {
  widgets: GalleryWidget[];
  nextCursor: string | null;
  counts?: WidgetCounts;
}

export interface UseWidgetsOptions {
  agentGroupId?: string | null;
}

export interface UseWidgetsResult {
  items: GalleryWidget[];
  nextCursor: string | null;
  counts: WidgetCounts;
  loading: boolean;
  loadingMore: boolean;
  error: ProductFailure | null;
  refresh: () => Promise<void>;
  loadMore: () => Promise<void>;
  removeItem: (id: string) => void;
}

const PAGE_LIMIT = 60;
const NO_COUNTS: WidgetCounts = { total: 0, byAgentGroup: {}, names: {} };
const REALTIME_STREAM_ENDPOINT = '/api/runtime-board/stream';
const WIDGETS_DIRTY_TYPES = ['widgets-dirty'] as const;

export function useWidgets(options: UseWidgetsOptions = {}): UseWidgetsResult {
  const agentGroupId = options.agentGroupId ?? null;
  const [items, setItems] = useState<GalleryWidget[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [counts, setCounts] = useState<WidgetCounts>(NO_COUNTS);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<ProductFailure | null>(null);
  const reqId = useRef(0);

  const fetchPage = useCallback(
    async (cursor: string | null): Promise<WidgetsResponse> => {
      const qs = new URLSearchParams({ limit: String(PAGE_LIMIT) });
      if (cursor != null) qs.set('cursor', cursor);
      if (agentGroupId) qs.set('agentGroupId', agentGroupId);
      const res = await apiFetch(`/api/runtime-board/widgets?${qs.toString()}`);
      if (!res.ok) throw await httpError(res);
      return (await res.json()) as WidgetsResponse;
    },
    [agentGroupId],
  );

  const refresh = useCallback(async () => {
    const id = ++reqId.current;
    setLoading(true);
    try {
      const page = await fetchPage(null);
      if (id !== reqId.current) return;
      setItems(page.widgets);
      setNextCursor(page.nextCursor);
      setCounts(page.counts ?? NO_COUNTS);
      setError(null);
    } catch (err) {
      if (id !== reqId.current) return;
      setError(requestFailure(err));
    } finally {
      if (id === reqId.current) setLoading(false);
    }
  }, [fetchPage]);

  const loadMore = useCallback(async () => {
    if (nextCursor == null) return;
    const id = reqId.current;
    setLoadingMore(true);
    try {
      const page = await fetchPage(nextCursor);
      if (id !== reqId.current) return;
      setItems((prev) => {
        const seen = new Set(prev.map((w) => w.id));
        return [...prev, ...page.widgets.filter((w) => !seen.has(w.id))];
      });
      setNextCursor(page.nextCursor);
      setCounts(page.counts ?? NO_COUNTS);
    } catch (err) {
      if (id !== reqId.current) return;
      setError(requestFailure(err));
    } finally {
      if (id === reqId.current) setLoadingMore(false);
    }
  }, [fetchPage, nextCursor]);

  const mergeTop = useCallback(async () => {
    const id = reqId.current;
    try {
      const page = await fetchPage(null);
      if (id !== reqId.current) return;
      setItems((prev) => {
        const topIds = new Set(page.widgets.map((w) => w.id));
        return [...page.widgets, ...prev.filter((w) => !topIds.has(w.id))];
      });
      setCounts(page.counts ?? NO_COUNTS);
      setError(null);
    } catch {}
  }, [fetchPage]);

  useRealtimeSignal(REALTIME_STREAM_ENDPOINT, WIDGETS_DIRTY_TYPES, () => void mergeTop());

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const removeItem = useCallback((id: string) => {
    const gone = itemsRef.current.find((w) => w.id === id);
    if (!gone) return;
    setItems((prev) => prev.filter((w) => w.id !== id));
    setCounts((c) => ({
      ...c,
      total: Math.max(c.total - 1, 0),
      byAgentGroup: {
        ...c.byAgentGroup,
        [gone.createdByAgentGroup]: Math.max((c.byAgentGroup[gone.createdByAgentGroup] ?? 1) - 1, 0),
      },
    }));
  }, []);

  useEffect(() => {
    void refresh();
    return () => {
      reqId.current++;
    };
  }, [refresh]);

  return { items, nextCursor, counts, loading, loadingMore, error, refresh, loadMore, removeItem };
}
