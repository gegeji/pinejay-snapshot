import { productFailure, type ProductFailure } from '../../../src/shared/i18n/product-errors';
import { ApiError, httpError } from '../lib/apiError';
import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../lib/apiFetch.js';

export interface ConversationSummary {
  thread_id: string;
  title: string | null;
  created_at: string;
  last_active_at: string;
}

export interface ConversationsResult {
  conversations: ConversationSummary[];
  loading: boolean;
  error: string | null;
  failure: ProductFailure | null;
  refresh: () => Promise<void>;
  create: () => Promise<string | null>;
}

export function useChronicleConversations(): ConversationsResult {
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [failure, setFailure] = useState<ProductFailure | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch('/api/chronicle/conversations');
      if (!res.ok) throw await httpError(res);
      const json = (await res.json()) as { conversations?: ConversationSummary[] };
      setConversations(json.conversations ?? []);
      setError(null);
      setFailure(null);
    } catch (err) {
      setError(
        err instanceof ApiError && err.status !== null
          ? `HTTP ${err.status}`
          : err instanceof Error
            ? err.message
            : String(err),
      );
      setFailure(
        err instanceof ApiError && err.failure.code !== 'http_error'
          ? err.failure
          : productFailure('chronicle_chat_list_failed', {}),
      );
    } finally {
      setLoading(false);
    }
  }, []);

  const create = useCallback(async (): Promise<string | null> => {
    try {
      const res = await apiFetch('/api/chronicle/conversations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (!res.ok) throw await httpError(res);
      const json = (await res.json()) as { threadId?: string };
      await refresh();
      return json.threadId ?? null;
    } catch (err) {
      setError(
        err instanceof ApiError && err.status !== null
          ? `HTTP ${err.status}`
          : err instanceof Error
            ? err.message
            : String(err),
      );
      setFailure(
        err instanceof ApiError && err.failure.code !== 'http_error'
          ? err.failure
          : productFailure('chronicle_chat_create_failed', {}),
      );
      return null;
    }
  }, [refresh]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { conversations, loading, error, failure, refresh, create };
}
