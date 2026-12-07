import { useCallback, useEffect, useRef, useState } from 'react';

import { mergeStreamItems, reconcileOptimistic, type OptimisticMessage } from '../pages/courses/courseStream';
import { apiFetch } from '../lib/apiFetch.js';
import { useDocumentVisible } from './useDocumentVisible.js';
import { useResume } from './useResume.js';
import type { CourseConversationMessage, CourseSentFile } from './useCourses';

export type CourseStreamOrigin = 'telegram' | 'web';

interface StreamItemBase {
  id: string;
  at: string;
  sessionId: string;
  sectionId: string | null;
}

export type CourseStreamItem =
  | (StreamItemBase & {
      kind: 'learner_message';
      origin: CourseStreamOrigin | null;
      text: string;
      voiceScene: CourseConversationMessage['voiceScene'];
    })
  | (StreamItemBase & {
      kind: 'tutor_message';
      text: string;
      voiceScene: CourseConversationMessage['voiceScene'];
      figures: Array<{ widgetId: string; title: string }>;
      files?: CourseSentFile[];
    })
  | (StreamItemBase & {
      kind: 'practice_card';
      activityId: string;
      move: string;
      title: string;
      prompt: string;
      options: string[];
    })
  | (StreamItemBase & { kind: 'practice_answer'; activityId: string; label: string; origin: CourseStreamOrigin })
  | (StreamItemBase & { kind: 'selection'; label: string; origin: CourseStreamOrigin });

interface CourseStreamResponse {
  items: CourseStreamItem[];
  cursor: string | null;
  hasMore: boolean;
}

export interface CourseActionOption {
  key: string;
  label: string;
  token: string;
}

export interface CourseActionsView {
  canSelect: boolean;
  handoff: { id: string; actions: CourseActionOption[] } | null;
  practice: {
    id: string;
    move: string;
    title: string;
    prompt: string;
    responseKind: string;
    options: CourseActionOption[];
    expectsText: boolean;
  } | null;
}

export interface CourseActionResult {
  httpStatus: number;
  status: 'accepted' | 'duplicate' | 'stale' | 'unknown' | 'error';
  selectedLabel: string | null;
  selectedVia: 'web' | 'telegram' | null;
  error: string | null;
}

const PAGE_LIMIT = 200;
const MAX_PAGES = 50;
const FALLBACK_POLL_MS = 30_000;

const coursePath = (courseKey: string) => `/api/runtime-board/courses/${encodeURIComponent(courseKey)}`;

function newRequestId(): string {
  const bytes = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await response.json();
    return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export interface CourseStreamState {
  items: CourseStreamItem[];
  optimistic: OptimisticMessage[];
  loading: boolean;
  failed: boolean;
  send: (text: string) => Promise<boolean>;
  retry: (requestId: string) => Promise<boolean>;
  refresh: () => Promise<void>;
}

export function useCourseStream(courseKey: string, onChanged?: () => void): CourseStreamState {
  const [items, setItems] = useState<CourseStreamItem[]>([]);
  const [optimistic, setOptimistic] = useState<OptimisticMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const cursorRef = useRef<string | null>(null);
  const itemsRef = useRef<CourseStreamItem[]>([]);
  const running = useRef(false);
  const again = useRef(false);
  const generation = useRef(0);
  const visible = useDocumentVisible();
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  const poll = useCallback(async () => {
    if (running.current) {
      again.current = true;
      return;
    }
    running.current = true;
    const mine = generation.current;
    let added = false;
    try {
      do {
        again.current = false;
        for (let page = 0; page < MAX_PAGES; page += 1) {
          const query = new URLSearchParams({ limit: String(PAGE_LIMIT) });
          if (cursorRef.current) query.set('cursor', cursorRef.current);
          const response = await apiFetch(`${coursePath(courseKey)}/stream?${query}`);
          if (mine !== generation.current) return;
          if (response.status === 400 && cursorRef.current) {
            cursorRef.current = null;
            itemsRef.current = [];
            continue;
          }
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const body = (await response.json()) as CourseStreamResponse;
          if (mine !== generation.current) return;
          const merged = mergeStreamItems(itemsRef.current, body.items);
          if (merged !== itemsRef.current && merged.length !== itemsRef.current.length) added = true;
          itemsRef.current = merged;
          if (body.cursor) cursorRef.current = body.cursor;
          if (!body.hasMore) break;
        }
        setItems(itemsRef.current);
        setOptimistic((current) => reconcileOptimistic(current, itemsRef.current));
        setFailed(false);
      } while (again.current);
      if (added) onChangedRef.current?.();
    } catch {
      if (mine === generation.current) setFailed(true);
    } finally {
      running.current = false;
      if (mine === generation.current) setLoading(false);
    }
  }, [courseKey]);

  useEffect(() => {
    generation.current += 1;
    cursorRef.current = null;
    itemsRef.current = [];
    running.current = false;
    setItems([]);
    setOptimistic([]);
    setLoading(true);
    void poll();
    return () => {
      generation.current += 1;
    };
  }, [courseKey, poll]);

  useEffect(() => {
    if (!visible) return;
    const timer = window.setInterval(() => void poll(), FALLBACK_POLL_MS);
    let source: EventSource | null = null;
    if (typeof EventSource !== 'undefined') {
      source = new EventSource(`${coursePath(courseKey)}/events`);
      source.onmessage = () => {
        void poll();
        onChangedRef.current?.();
      };
      source.onopen = () => void poll();
    }
    return () => {
      window.clearInterval(timer);
      source?.close();
    };
  }, [courseKey, poll, visible]);

  useResume(() => {
    void poll();
    onChangedRef.current?.();
  });

  const post = useCallback(
    async (entry: OptimisticMessage): Promise<boolean> => {
      const update = (patch: Partial<OptimisticMessage>) =>
        setOptimistic((current) =>
          current.map((candidate) =>
            candidate.requestId === entry.requestId ? { ...candidate, ...patch } : candidate,
          ),
        );
      update({ status: 'sending', error: undefined });
      try {
        const response = await apiFetch(`${coursePath(courseKey)}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: entry.text, requestId: entry.requestId }),
        });
        const body = await readJson(response);
        if (!response.ok) {
          update({ status: 'failed', error: typeof body.error === 'string' ? body.error : `http_${response.status}` });
          return false;
        }
        update({ status: 'sent', messageId: typeof body.messageId === 'string' ? body.messageId : undefined });
        void poll();
        onChangedRef.current?.();
        return true;
      } catch {
        update({ status: 'failed', error: 'network' });
        return false;
      }
    },
    [courseKey, poll],
  );

  const send = useCallback(
    (text: string) => {
      const entry: OptimisticMessage = {
        requestId: newRequestId(),
        text,
        at: new Date().toISOString(),
        status: 'sending',
      };
      setOptimistic((current) => [...current, entry]);
      return post(entry);
    },
    [post],
  );

  const retry = useCallback(
    (requestId: string) => {
      const entry = optimistic.find((candidate) => candidate.requestId === requestId);
      return entry ? post(entry) : Promise.resolve(false);
    },
    [optimistic, post],
  );

  return { items, optimistic, loading, failed, send, retry, refresh: poll };
}

export interface CourseActionsState {
  view: CourseActionsView | null;
  refresh: () => Promise<void>;
  select: (token: string) => Promise<CourseActionResult>;
}

export function useCourseActions(courseKey: string): CourseActionsState {
  const [view, setView] = useState<CourseActionsView | null>(null);
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    const mine = generation.current;
    try {
      const response = await apiFetch(`${coursePath(courseKey)}/actions`);
      if (!response.ok || mine !== generation.current) return;
      setView((await response.json()) as CourseActionsView);
    } catch {}
  }, [courseKey]);

  useEffect(() => {
    generation.current += 1;
    setView(null);
    void refresh();
    return () => {
      generation.current += 1;
    };
  }, [courseKey, refresh]);

  const select = useCallback(
    async (token: string): Promise<CourseActionResult> => {
      try {
        const response = await apiFetch(`${coursePath(courseKey)}/actions/${encodeURIComponent(token)}`, {
          method: 'POST',
        });
        const body = await readJson(response);
        const status = body.status;
        const result: CourseActionResult = {
          httpStatus: response.status,
          status:
            status === 'accepted' || status === 'duplicate' || status === 'stale' || status === 'unknown'
              ? status
              : 'error',
          selectedLabel: typeof body.selectedLabel === 'string' ? body.selectedLabel : null,
          selectedVia: body.selectedVia === 'web' || body.selectedVia === 'telegram' ? body.selectedVia : null,
          error: typeof body.error === 'string' ? body.error : null,
        };
        void refresh();
        return result;
      } catch {
        return { httpStatus: 0, status: 'error', selectedLabel: null, selectedVia: null, error: 'network' };
      }
    },
    [courseKey, refresh],
  );

  return { view, refresh, select };
}
