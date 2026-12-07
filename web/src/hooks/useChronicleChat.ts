import { productFailure, type ProductFailure } from '../../../src/shared/i18n/product-errors';
import { ApiError, httpError } from '../lib/apiError';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/apiFetch.js';
import { useDocumentVisible } from './useDocumentVisible.js';
import { useResume } from './useResume.js';

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
}

export interface ChatResult {
  messages: ChatMessage[];
  loading: boolean;
  error: string | null;
  readFailure: ProductFailure | null;
  sendFailure: ProductFailure | null;
  send: (text: string) => Promise<void>;
  retry: () => void;
}

export function useChronicleChat(threadId: string | null): ChatResult {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [readFailure, setReadFailure] = useState<ProductFailure | null>(null);
  const [sendFailure, setSendFailure] = useState<ProductFailure | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const esRef = useRef<EventSource | null>(null);
  const historyRefreshRef = useRef<(() => Promise<void>) | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [historyReady, setHistoryReady] = useState(false);
  const visible = useDocumentVisible();

  useEffect(() => {
    if (!threadId) {
      setMessages([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setHistoryReady(false);
    setError(null);
    setReadFailure(null);
    setSendFailure(null);
    setSendError(null);
    let latest = 0;
    void (async () => {
      const loadHistory = async (showLoading = false): Promise<void> => {
        if (showLoading) setLoading(true);
        const mine = ++latest;
        try {
          const res = await apiFetch(`/api/chronicle/conversations/${encodeURIComponent(threadId)}/messages`);
          if (!res.ok) throw await httpError(res);
          const json = (await res.json()) as { messages?: ChatMessage[] };
          if (!cancelled && mine === latest) {
            setMessages(json.messages ?? []);
            setError(null);
            setReadFailure(null);
          }
        } catch (err) {
          if (!cancelled && mine === latest) {
            setError(
              err instanceof ApiError && err.status !== null
                ? `HTTP ${err.status}`
                : err instanceof Error
                  ? err.message
                  : String(err),
            );
            setReadFailure(
              err instanceof ApiError && err.failure.code !== 'http_error'
                ? err.failure
                : productFailure('chronicle_chat_read_failed', {}),
            );
          }
        } finally {
          if (showLoading && !cancelled) setLoading(false);
        }
      };
      historyRefreshRef.current = () => loadHistory(false);
      await loadHistory(true);

      if (!cancelled) setHistoryReady(true);
    })();

    return () => {
      cancelled = true;
      if (historyRefreshRef.current) historyRefreshRef.current = null;
    };
  }, [threadId, attempt]);

  useEffect(() => {
    if (!threadId || !historyReady || !visible) return;
    const es = new EventSource(`/api/chronicle/conversations/${encodeURIComponent(threadId)}/stream`);
    es.onmessage = (e: MessageEvent) => {
      try {
        JSON.parse(e.data as string) as { role: 'assistant'; content: string };
        void historyRefreshRef.current?.();
      } catch {}
    };
    es.onopen = () => void historyRefreshRef.current?.();
    es.onerror = () => {};
    esRef.current = es;
    return () => {
      es.close();
      if (esRef.current === es) esRef.current = null;
    };
  }, [threadId, attempt, historyReady, visible]);

  useResume(() => {
    void historyRefreshRef.current?.();
  }, Boolean(threadId));

  const send = useCallback(
    async (text: string) => {
      if (!threadId || !text.trim()) return;
      setSendError(null);
      setSendFailure(null);
      try {
        const res = await apiFetch(`/api/chronicle/conversations/${encodeURIComponent(threadId)}/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text }),
        });
        if (!res.ok) throw await httpError(res);
        await historyRefreshRef.current?.();
      } catch (err) {
        setSendError(
          err instanceof ApiError && err.status !== null
            ? `HTTP ${err.status}`
            : err instanceof Error
              ? err.message
              : String(err),
        );
        setSendFailure(
          err instanceof ApiError && err.failure.code !== 'http_error'
            ? err.failure
            : productFailure('chronicle_chat_send_failed', {}),
        );
      }
    },
    [threadId],
  );

  return {
    messages,
    loading,
    error: sendError ?? error,
    readFailure,
    sendFailure,
    send,
    retry: () => setAttempt((value) => value + 1),
  };
}
