import { type MessageRef } from '../../../src/shared/i18n/messages';
import { httpError, requestFailure } from '../lib/apiError';
import { type ProductFailure } from '../../../src/shared/i18n/product-errors';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/apiFetch.js';

export interface WordbankPhrase {
  id: string;
  createdAt: string;
  expression: string;
  requestedExpression: string;
  language: string;
  topic: string;
  source: { titleMessage?: MessageRef; title: string; location: string; url: string; date: string };
  quote: string;
  meaning: string;
  explanation: string;
  simpleRewrite: string;
  tags: string[];
}

export interface WordbankTopic {
  slug: string;
  topic: string;
  count: number;
}

export interface EudicWord {
  word: string;
  phon: string;
  exp: string;
  context: string;
  star: number;
  addTime: string;
}

export interface EudicWordRow extends EudicWord {
  organized: boolean | null;
}

export interface WordbankResponse {
  generatedAt: string;
  phrases: {
    entries: WordbankPhrase[];
    total: number;
    topics: WordbankTopic[];
    nextOffset: number | null;
  };
  eudic: {
    available: boolean;
    source: 'database' | 'none';
    sourceLabel: string;
    sourceLabelMessage?: MessageRef;
    snapshotId: string;
    importedAt: string;
    total: number;
    words: EudicWordRow[];
    message?: string;
    mode: 'newest' | 'shuffle';
    batch?: { index: number; count: number };
    nextOffset: number | null;
  };
  readErrors: { source: string; message: string; failure?: ProductFailure }[];
}

export interface UseWordbankResult {
  data: WordbankResponse | null;
  loading: boolean;
  error: ProductFailure | null;
  mode: 'newest' | 'shuffle';
  showNewest: () => Promise<void>;
  shuffleNext: () => Promise<void>;
  loadMorePhrases: () => Promise<void>;
  loadMoreEudic: () => Promise<void>;
  loadingMore: 'phrases' | 'eudic' | null;
}

const SHUFFLE_STORE_KEY = 'word-eudic-shuffle-24';

function loadStored(): { source: string; index: number } | null {
  try {
    const raw = localStorage.getItem(SHUFFLE_STORE_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as { source?: unknown; index?: unknown };
    if (typeof v.source === 'string' && typeof v.index === 'number') return { source: v.source, index: v.index };
  } catch {}
  return null;
}

function saveStored(source: string, index: number): void {
  try {
    localStorage.setItem(SHUFFLE_STORE_KEY, JSON.stringify({ source, index }));
  } catch {}
}

export function useWordbank(): UseWordbankResult {
  const [data, setData] = useState<WordbankResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ProductFailure | null>(null);
  const [mode, setMode] = useState<'newest' | 'shuffle'>('newest');
  const [loadingMore, setLoadingMore] = useState<'phrases' | 'eudic' | null>(null);
  const reqId = useRef(0);
  const sourceRef = useRef('');

  const load = useCallback(async (params: { force?: boolean; shuffle?: boolean; batch?: number }) => {
    const id = ++reqId.current;
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (params.force) qs.set('refresh', '1');
      if (params.shuffle) {
        qs.set('shuffle', '1');
        qs.set('batch', String(params.batch ?? 0));
      }
      const q = qs.toString();
      const res = await apiFetch(`/api/runtime-board/wordbank${q ? `?${q}` : ''}`);
      if (!res.ok) throw await httpError(res);
      const json = (await res.json()) as WordbankResponse;
      if (id !== reqId.current) return;
      setData(json);
      setMode(json.eudic.mode);
      setError(null);
      sourceRef.current = json.eudic.snapshotId;
      if (json.eudic.mode === 'shuffle' && json.eudic.batch) {
        saveStored(json.eudic.snapshotId, json.eudic.batch.index);
      }
    } catch (err) {
      if (id !== reqId.current) return;
      setError(requestFailure(err));
    } finally {
      if (id === reqId.current) setLoading(false);
    }
  }, []);

  const showNewest = useCallback(() => load({}), [load]);

  const shuffleNext = useCallback(() => {
    const stored = loadStored();
    const next = stored && stored.source === sourceRef.current ? stored.index + 1 : 0;
    return load({ shuffle: true, batch: next });
  }, [load]);

  const loadArchivePage = useCallback(
    async (kind: 'phrases' | 'eudic') => {
      if (!data || loadingMore) return;
      const offset = kind === 'phrases' ? data.phrases.nextOffset : data.eudic.nextOffset;
      if (offset == null) return;
      setLoadingMore(kind);
      try {
        const qs = new URLSearchParams({ [kind === 'phrases' ? 'phraseOffset' : 'eudicOffset']: String(offset) });
        const res = await apiFetch(`/api/runtime-board/wordbank?${qs}`);
        if (!res.ok) throw await httpError(res);
        const page = (await res.json()) as WordbankResponse;
        setData((current) => {
          if (!current) return page;
          return kind === 'phrases'
            ? {
                ...current,
                phrases: { ...page.phrases, entries: [...current.phrases.entries, ...page.phrases.entries] },
                readErrors: page.readErrors,
              }
            : {
                ...current,
                eudic: { ...page.eudic, words: [...current.eudic.words, ...page.eudic.words] },
                readErrors: page.readErrors,
              };
        });
        setError(null);
      } catch (err) {
        setError(requestFailure(err));
      } finally {
        setLoadingMore(null);
      }
    },
    [data, loadingMore],
  );

  useEffect(() => {
    void load({});
    return () => {
      reqId.current++;
    };
  }, [load]);

  return {
    data,
    loading,
    error,
    mode,
    showNewest,
    shuffleNext,
    loadMorePhrases: () => loadArchivePage('phrases'),
    loadMoreEudic: () => loadArchivePage('eudic'),
    loadingMore,
  };
}
