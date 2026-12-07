import { useCallback, useSyncExternalStore } from 'react';
import { apiFetch } from '../lib/apiFetch';
import { httpError } from '../lib/apiError';
import { subscribeRealtimeSignal } from './useRealtimeSignal';
import { subscribeResume } from './useResume';
import type { WorkItem } from '../../../src/extensions/development/types';

export const APPROVALS_ENDPOINT = '/api/runtime-board/development/approvals';
export const APPROVALS_FALLBACK_POLL_MS = 60_000;
const STREAM_ENDPOINT = '/api/runtime-board/stream';
const DIRTY_TYPES = ['development-approvals-dirty'] as const;

export interface ApprovalQueueState<T = WorkItem[]> {
  data: T | null;
  loading: boolean;
  error: Error | null;
}

export interface ApprovalQueue<T = WorkItem[]> extends ApprovalQueueState<T> {
  refresh: () => Promise<void>;
}

interface Source {
  state: ApprovalQueueState<any>;
  body: string | null;
  listeners: Set<() => void>;
  controller: AbortController | null;
  running: Promise<void> | null;
  queued: Promise<void> | null;
  detach: () => void;
}

const INITIAL: ApprovalQueueState<any> = { data: null, loading: true, error: null };
const sources = new Map<string, Source>();

export function approvalQueueUrl(processed: boolean): string {
  return APPROVALS_ENDPOINT + (processed ? '?view=processed' : '');
}

function isHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function publish(source: Source, next: ApprovalQueueState<any>): void {
  const prev = source.state;
  if (next.data === prev.data && next.loading === prev.loading && next.error === prev.error) return;
  source.state = next;
  for (const listener of [...source.listeners]) listener();
}

function request(url: string, source: Source): Promise<void> {
  const controller = new AbortController();
  source.controller = controller;
  const task: Promise<void> = (async () => {
    try {
      const res = await apiFetch(url, { signal: controller.signal });
      if (!res.ok) throw await httpError(res);
      const json: unknown = await res.json();
      const body = JSON.stringify(json);
      const data = body === source.body ? source.state.data : json;
      source.body = body;
      publish(source, { data, loading: false, error: null });
    } catch (err) {
      if (controller.signal.aborted || (err as { name?: string }).name === 'AbortError') return;
      const error = err instanceof Error ? err : new Error(String(err));
      const prev = source.state.error;
      publish(source, {
        data: source.state.data,
        loading: false,
        error: prev && prev.message === error.message ? prev : error,
      });
    }
  })().finally(() => {
    if (source.running === task) source.running = null;
  });
  source.running = task;
  return task;
}

function refreshSource(url: string): Promise<void> {
  const source = sources.get(url);
  if (!source) return Promise.resolve();
  if (!source.running) return request(url, source);
  source.queued ??= source.running.then(() => {
    source.queued = null;
    return sources.get(url) === source ? request(url, source) : undefined;
  });
  return source.queued;
}

function subscribe(url: string, listener: () => void): () => void {
  let source = sources.get(url);
  if (!source) {
    let stale = false;
    const trigger = () => {
      if (isHidden()) {
        stale = true;
        return;
      }
      stale = false;
      void refreshSource(url);
    };
    const onVisibility = () => {
      if (!isHidden() && stale) trigger();
    };
    const unsubscribeStream = subscribeRealtimeSignal(STREAM_ENDPOINT, DIRTY_TYPES, trigger);
    const unsubscribeResume = subscribeResume((reason) => {
      if (reason !== 'visible') trigger();
    });
    window.addEventListener('focus', trigger);
    document.addEventListener('visibilitychange', onVisibility);
    const timer = window.setInterval(trigger, APPROVALS_FALLBACK_POLL_MS);
    source = {
      state: INITIAL,
      body: null,
      listeners: new Set(),
      controller: null,
      running: null,
      queued: null,
      detach: () => {
        unsubscribeStream();
        unsubscribeResume();
        window.removeEventListener('focus', trigger);
        document.removeEventListener('visibilitychange', onVisibility);
        window.clearInterval(timer);
      },
    };
    sources.set(url, source);
  }
  source.listeners.add(listener);
  if (!source.running) void refreshSource(url);
  const owned = source;
  return () => {
    owned.listeners.delete(listener);
    if (owned.listeners.size > 0) return;
    owned.detach();
    owned.controller?.abort();
    if (sources.get(url) === owned) sources.delete(url);
  };
}

export function useApprovalQueue(processed = false): ApprovalQueue {
  return useQueue<WorkItem[]>(approvalQueueUrl(processed));
}

export const CONFIRMATIONS_ENDPOINT = '/api/runtime-board/development/confirmations';

export interface PendingConfirmation {
  itemId: string;
  itemTitle: string;
  conditionId: string;
  label: string | null;
  text: string;
  since: string;
  running: boolean;
}

export function useConfirmationQueue(): ApprovalQueue<PendingConfirmation[]> {
  return useQueue<PendingConfirmation[]>(CONFIRMATIONS_ENDPOINT);
}

function useQueue<T>(url: string): ApprovalQueue<T> {
  const state = useSyncExternalStore(
    useCallback((listener: () => void) => subscribe(url, listener), [url]),
    () => sources.get(url)?.state ?? INITIAL,
  );
  const refresh = useCallback(() => refreshSource(url), [url]);
  return { ...(state as ApprovalQueueState<T>), refresh };
}
