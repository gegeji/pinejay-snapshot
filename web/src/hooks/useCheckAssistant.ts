import { useCallback, useEffect, useRef, useState } from 'react';

import { apiFetch } from '../lib/apiFetch';
import { useDocumentVisible } from './useDocumentVisible';
import { usePolling } from './usePolling';

export type CheckAssistantState = 'none' | 'standby' | 'starting' | 'online' | 'ended' | 'unavailable';

export interface CheckAssistantTurn {
  role: 'user' | 'assistant';
  text: string;
  at: string;
}

export interface CheckAssistantLog {
  id: number;
  sessionId: string;
  reason: string;
  turns: CheckAssistantTurn[];
  endedAt: string;
}

export interface CheckAssistantView {
  requestId: number;
  state: CheckAssistantState;
  model: string;
  working: boolean;
  turns: CheckAssistantTurn[];
  logs: CheckAssistantLog[];
}

export interface CheckAssistant {
  view: CheckAssistantView | null;
  sending: boolean;
  failed: boolean;
  say: (text: string) => Promise<boolean>;
  retry: () => Promise<void>;
  refresh: () => Promise<void>;
}

const BASE = '/api/chronicle/check-assistant';

async function call(path: string, body?: Record<string, unknown>): Promise<CheckAssistantView> {
  const res = await apiFetch(
    path,
    body === undefined
      ? undefined
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
  );
  const json = (await res.json()) as Partial<CheckAssistantView> & { ok?: boolean; error?: string };
  if (!res.ok || json.ok === false) throw new Error(json.error ?? `HTTP ${res.status}`);
  if (typeof json.state !== 'string' || !Array.isArray(json.turns) || !Array.isArray(json.logs))
    throw new Error('not a check assistant view');
  return json as CheckAssistantView;
}

export function useCheckAssistant(requestId: number | null, open: boolean, onView: () => void): CheckAssistant {
  const [view, setView] = useState<CheckAssistantView | null>(null);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const visible = useDocumentVisible();
  const onViewRef = useRef(onView);
  onViewRef.current = onView;
  const waking = useRef(false);

  const refresh = useCallback(async () => {
    if (requestId === null) return;
    try {
      setView(await call(`${BASE}/${requestId}`));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [requestId]);

  const bringOnline = useCallback(async () => {
    if (requestId === null || waking.current) return;
    waking.current = true;
    try {
      setView(await call(`${BASE}/${requestId}/open`, {}));
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      waking.current = false;
    }
  }, [requestId]);

  useEffect(() => {
    setView(null);
    if (requestId === null) return;
    if (open) void bringOnline();
    else void refresh();
  }, [requestId, open, bringOnline, refresh]);

  useEffect(() => {
    if (open && visible && view && (view.state === 'standby' || view.state === 'none')) void bringOnline();
  }, [open, visible, view, bringOnline]);

  useEffect(() => {
    if (requestId === null || !visible || typeof EventSource === 'undefined') return;
    const es = new EventSource(`${BASE}/${requestId}/stream`);
    es.onmessage = (e: MessageEvent) => {
      try {
        const message = JSON.parse(e.data as string) as { event?: string };
        if (message.event === 'check-view') onViewRef.current();
        void refresh();
        if (message.event === 'check-assistant') onViewRef.current();
      } catch {}
    };
    es.onerror = () => {};
    return () => es.close();
  }, [requestId, visible, refresh]);

  usePolling(() => void refresh(), 3000, {
    enabled: view !== null && (view.working || view.state === 'starting'),
  });

  const say = useCallback(
    async (text: string) => {
      if (requestId === null || !text.trim()) return false;
      setSending(true);
      try {
        setView(await call(`${BASE}/${requestId}/say`, { text: text.trim() }));
        return true;
      } catch {
        await refresh();
        return false;
      } finally {
        setSending(false);
      }
    },
    [requestId, refresh],
  );

  const retry = useCallback(async () => {
    if (requestId === null) return;
    setSending(true);
    try {
      setView(await call(`${BASE}/${requestId}/retry`, {}));
    } catch {
      await refresh();
    } finally {
      setSending(false);
    }
  }, [requestId, refresh]);

  return { view, sending, failed, say, retry, refresh };
}
