import type { MessageRef } from '../../../src/shared/i18n/messages';
import { ApiError, httpError, requestFailure } from '../lib/apiError';
import { productFailure, type ProductFailure } from '../../../src/shared/i18n/product-errors';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/apiFetch.js';

export interface ViewpointEntry {
  id: string;
  createdAt: string;
  question: string;
  viewpoint: string;
  language: string;
  topic: string;
  source: {
    titleMessage?: MessageRef;
    title: string;
    author: string;
    publication: string;
    url: string;
    location: string;
    date: string;
  };
  quote: string;
  tags: string[];
}

export interface ViewpointTopic {
  slug: string;
  topic: string;
  count: number;
}

export interface ViewpointsResponse {
  generatedAt: string;
  entries: ViewpointEntry[];
  total: number;
  topics: ViewpointTopic[];
  readErrors: { source: string; message: string; failure?: ProductFailure }[];
  nextOffset: number | null;
}

export interface UseViewpointsResult {
  data: ViewpointsResponse | null;
  loading: boolean;
  error: ProductFailure | null;
  refresh: () => Promise<void>;
  complete: boolean;
}

export function useViewpoints(): UseViewpointsResult {
  const [data, setData] = useState<ViewpointsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ProductFailure | null>(null);
  const [complete, setComplete] = useState(false);
  const reqId = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    const id = ++reqId.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setComplete(false);
    try {
      const read = async (offset: number | null) => {
        const res = await apiFetch(
          offset == null ? '/api/runtime-board/viewpoints' : `/api/runtime-board/viewpoints?offset=${offset}`,
          { signal: controller.signal },
        );
        if (!res.ok) throw await httpError(res);
        const page = (await res.json()) as ViewpointsResponse;
        if (id !== reqId.current || controller.signal.aborted) throw new DOMException('aborted', 'AbortError');
        const databaseError = page.readErrors?.find((item) => item.source === 'viewpoints-database');
        if (databaseError)
          throw new ApiError(
            null,
            databaseError.failure ?? productFailure('tools_source_read_failed', { source: databaseError.source }),
          );
        return page;
      };
      const json = await read(null);
      if (id !== reqId.current) return;
      const entries = [...json.entries];
      const offsets = new Set<number>();
      const entryIds = new Set(entries.map((entry) => entry.id).filter(Boolean));
      if (entryIds.size !== entries.filter((entry) => entry.id).length)
        throw new ApiError(null, productFailure('tools_viewpoints_duplicate', {}));
      let next = json.nextOffset;
      while (next != null) {
        if (offsets.has(next)) throw new ApiError(null, productFailure('tools_viewpoints_stalled', {}));
        offsets.add(next);
        const page = await read(next);
        if (page.entries.length === 0) throw new ApiError(null, productFailure('tools_viewpoints_empty_page', {}));
        for (const entry of page.entries) {
          if (!entry.id) continue;
          if (entryIds.has(entry.id)) throw new ApiError(null, productFailure('tools_viewpoints_duplicate', {}));
          entryIds.add(entry.id);
        }
        entries.push(...page.entries);
        next = page.nextOffset;
      }
      if (entries.length !== json.total)
        throw new ApiError(
          null,
          productFailure('tools_viewpoints_incomplete', { shown: entries.length, total: json.total }),
        );
      if (id !== reqId.current || controller.signal.aborted) return;
      setData({ ...json, entries, nextOffset: null });
      setComplete(true);
      setError(null);
    } catch (err) {
      if (id !== reqId.current || controller.signal.aborted) return;
      setError(requestFailure(err));
    } finally {
      if (id === reqId.current && !controller.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    return () => {
      reqId.current++;
      controllerRef.current?.abort();
    };
  }, [refresh]);

  return { data, loading, error, refresh, complete };
}
