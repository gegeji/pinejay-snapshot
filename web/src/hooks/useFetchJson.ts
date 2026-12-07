import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/apiFetch.js';
import { httpError } from '../lib/apiError.js';

export interface UseFetchJsonOptions<T> {
  reset?: boolean;
  select?: (json: unknown, res: Response) => T;
  checkHttp?: boolean;
}

export interface FetchJsonResult<T> {
  data: T | null;
  dataUrl: string | null;
  loading: boolean;
  refreshing: boolean;
  error: Error | null;
  refresh: () => Promise<void>;
}

export function useFetchJson<T>(url: string | null, options: UseFetchJsonOptions<T> = {}): FetchJsonResult<T> {
  const { reset = false } = options;
  const [data, setData] = useState<T | null>(null);
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(url !== null);
  const [error, setError] = useState<Error | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const lastBodyRef = useRef<{ url: string; body: string } | null>(null);

  const selectRef = useRef(options.select);
  selectRef.current = options.select;
  const checkHttpRef = useRef(options.checkHttp);
  checkHttpRef.current = options.checkHttp;

  const fetchOnce = useCallback(async () => {
    if (url === null) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setRefreshing(true);
    try {
      const res = await apiFetch(url, { signal: controller.signal });
      if (checkHttpRef.current !== false && !res.ok) throw await httpError(res);
      const json = (await res.json()) as unknown;
      if (abortRef.current !== controller || controller.signal.aborted) return;
      const body = JSON.stringify(json);
      const last = lastBodyRef.current;
      if (!(last && last.url === url && last.body === body)) {
        const value = selectRef.current ? selectRef.current(json, res) : (json as T);
        lastBodyRef.current = { url, body };
        setData(value);
        setDataUrl(url);
      }
      setError(null);
    } catch (err) {
      if ((err as { name?: string }).name === 'AbortError') return;
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      if (abortRef.current === controller) setRefreshing(false);
    }
  }, [url]);

  useEffect(() => {
    if (url === null) {
      abortRef.current?.abort();
      if (reset) {
        setData(null);
        setDataUrl(null);
        setError(null);
        lastBodyRef.current = null;
      }
      setRefreshing(false);
      return;
    }
    void fetchOnce();
    return () => abortRef.current?.abort();
  }, [url, reset, fetchOnce]);

  const loading = refreshing && (data === null || dataUrl !== url);
  return { data, dataUrl, loading, refreshing, error, refresh: fetchOnce };
}
