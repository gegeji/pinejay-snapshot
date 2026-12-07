import { useEffect, useLayoutEffect } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';

const STORAGE_KEY = 'pinejay.navigation-history';
const LIMIT = 100;
const RESTORE_WINDOW_MS = 2000;
const RESTORE_INTERVAL_MS = 50;
const RESTORE_ON_CONTENT_MS = 15_000;

type Step = { pathname: string; search: string; scroll: Record<string, number>; title?: string };
type StepRecord = Record<number, Step>;

let steps: StepRecord = load();

function load(): StepRecord {
  if (typeof window === 'undefined') return {};
  if (typeof (window.history.state as { idx?: unknown } | null)?.idx !== 'number') {
    try {
      window.sessionStorage.removeItem(STORAGE_KEY);
    } catch {}
    return {};
  }
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? (parsed as StepRecord) : {};
  } catch {
    return {};
  }
}

let saveQueued = false;
function save(): void {
  if (saveQueued) return;
  saveQueued = true;
  queueMicrotask(() => {
    saveQueued = false;
    try {
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(steps));
    } catch {}
  });
}

export function currentHistoryIndex(): number | null {
  const idx = (window.history.state as { idx?: unknown } | null)?.idx;
  return typeof idx === 'number' ? idx : null;
}

function scrollers(): Array<[string, HTMLElement]> {
  const found: Array<[string, HTMLElement]> = [];
  const main = document.querySelector<HTMLElement>('main');
  if (main) found.push(['main', main]);
  const seen = new Map<string, number>();
  for (const element of document.querySelectorAll<HTMLElement>('[data-scroll-restore]')) {
    const name = element.dataset.scrollRestore || 'scroller';
    const n = seen.get(name) ?? 0;
    seen.set(name, n + 1);
    found.push([`${name}:${n}`, element]);
  }
  return found;
}

export function recordStep(idx: number, pathname: string, search: string, pushed: boolean): void {
  const previous = steps[idx];
  const same = previous && previous.pathname === pathname && previous.search === search;
  if (pushed) {
    for (const key of Object.keys(steps)) if (Number(key) >= idx) delete steps[Number(key)];
  }
  steps[idx] = same && !pushed ? { ...previous } : { pathname, search, scroll: {} };
  for (const key of Object.keys(steps)) if (Number(key) < idx - LIMIT) delete steps[Number(key)];
  save();
}

function pageTitle(): string | null {
  const heading =
    document.querySelector<HTMLElement>('main [data-page-title]') ?? document.querySelector<HTMLElement>('main h1');
  const text = heading?.textContent?.replace(/\s+/g, ' ').trim();
  return text ? text : null;
}

function rememberTitle(): void {
  const idx = currentHistoryIndex();
  const step = idx === null ? undefined : steps[idx];
  if (!step) return;
  const title = pageTitle();
  if (!title || title === step.title) return;
  step.title = title;
  save();
}

function rememberScroll(): void {
  const idx = currentHistoryIndex();
  const step = idx === null ? undefined : steps[idx];
  if (!step) return;
  const scroll: Record<string, number> = {};
  for (const [name, element] of scrollers()) if (element.scrollTop > 0) scroll[name] = element.scrollTop;
  step.scroll = scroll;
  save();
}

export function previousStep(): { pathname: string; search: string; title: string | null } | null {
  const idx = currentHistoryIndex();
  if (idx === null || idx === 0) return null;
  const step = steps[idx - 1];
  return step ? { pathname: step.pathname, search: step.search, title: step.title ?? null } : null;
}

export function restoreScroll(saved: Record<string, number>): () => void {
  const pending = new Map(Object.entries(saved));
  if (!pending.size) return () => {};
  const started = Date.now();
  let timer = 0;
  let deadline = 0;
  let stopped = false;
  const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(() => attempt(false));
  const written = new Map<Element, number>();
  const onScroll = (event: Event) => {
    const element = event.target;
    if (!(element instanceof HTMLElement) || !written.has(element)) return;
    const top = element.scrollTop;
    const clampedToBottom =
      Math.abs(top - Math.max(0, element.scrollHeight - element.clientHeight)) <= 1 && top < written.get(element)!;
    if (Math.abs(top - written.get(element)!) > 1 && !clampedToBottom) stop();
  };
  const stop = () => {
    stopped = true;
    document.removeEventListener('scroll', onScroll, true);
    window.clearTimeout(timer);
    window.clearTimeout(deadline);
    observer?.disconnect();
    for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const) {
      window.removeEventListener(type, stop, true);
    }
  };
  for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const) {
    window.addEventListener(type, stop, true);
  }
  const attempt = (polling: boolean) => {
    if (stopped) return;
    for (const [name, element] of scrollers()) {
      const top = pending.get(name);
      if (top === undefined) continue;
      element.scrollTop = top;
      written.set(element, element.scrollTop);
      if (Math.abs(element.scrollTop - top) <= 1) pending.delete(name);
    }
    const elapsed = Date.now() - started;
    if (!pending.size || elapsed >= RESTORE_ON_CONTENT_MS) stop();
    else if (polling && elapsed < RESTORE_WINDOW_MS)
      timer = window.setTimeout(() => attempt(true), RESTORE_INTERVAL_MS);
  };
  observer?.observe(document.body, { childList: true, subtree: true });
  document.addEventListener('scroll', onScroll, true);
  deadline = window.setTimeout(stop, RESTORE_ON_CONTENT_MS);
  attempt(true);
  return stop;
}

export function useNavigationHistory(): void {
  const location = useLocation();
  const navigationType = useNavigationType();

  useEffect(() => {
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        rememberScroll();
      });
    };
    document.addEventListener('scroll', onScroll, true);
    document.addEventListener('pointerdown', rememberTitle, true);
    document.addEventListener('keydown', rememberTitle, true);
    return () => {
      document.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('pointerdown', rememberTitle, true);
      document.removeEventListener('keydown', rememberTitle, true);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, []);

  useLayoutEffect(() => {
    const idx = currentHistoryIndex();
    if (idx === null) return;
    const saved = navigationType === 'POP' ? steps[idx]?.scroll : undefined;
    recordStep(idx, location.pathname, location.search, navigationType === 'PUSH');
    if (!saved) return;
    return restoreScroll({ ...saved });
  }, [location.key, location.pathname, location.search, navigationType]);
}

export function resetNavigationHistory(): void {
  steps = {};
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {}
}
