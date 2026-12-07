import { useEffect, useRef } from 'react';

const CHORD_TIMEOUT_MS = 1000;

const ROW_SELECTOR = '[data-event-id],[data-session-id],[data-task-id]';

function isEditable(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  return false;
}

function activeLensRoot(): HTMLElement | null {
  return document.querySelector<HTMLElement>('section[data-lens]');
}

function focusRowByDelta(delta: 1 | -1): void {
  const root = activeLensRoot();
  if (!root) return;
  const rows = Array.from(root.querySelectorAll<HTMLElement>(ROW_SELECTOR));
  if (rows.length === 0) return;
  const current = rows.indexOf(document.activeElement as HTMLElement);
  const nextIdx =
    current === -1 ? (delta === 1 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, current + delta));
  rows[nextIdx]?.focus();
}

export interface KeyboardMapCallbacks {
  navigateTo: (path: '/issues' | '/agents') => void;
  refresh: () => void;
  cycleTheme: () => void;
  toggleCheatSheet: () => void;
  onEscape: () => void;
}

export function useKeyboardMap(cb: KeyboardMapCallbacks): void {
  const cbRef = useRef(cb);
  cbRef.current = cb;

  useEffect(() => {
    let chordPending = false;
    let chordTimer: number | null = null;

    function clearChord(): void {
      chordPending = false;
      if (chordTimer !== null) {
        window.clearTimeout(chordTimer);
        chordTimer = null;
      }
    }

    function handle(e: KeyboardEvent): void {
      const isMeta = e.metaKey || e.ctrlKey;

      if (e.key === 'Escape') {
        clearChord();
        cbRef.current.onEscape();
        return;
      }
      if (isEditable(e.target)) return;
      if (isMeta) return;

      if (chordPending) {
        if (e.key === 'i') {
          e.preventDefault();
          clearChord();
          cbRef.current.navigateTo('/issues');
          return;
        }
        if (e.key === 's') {
          e.preventDefault();
          clearChord();
          cbRef.current.navigateTo('/agents');
          return;
        }
        clearChord();
        return;
      }

      switch (e.key) {
        case 'g':
          chordPending = true;
          chordTimer = window.setTimeout(clearChord, CHORD_TIMEOUT_MS);
          return;
        case 'j':
          e.preventDefault();
          focusRowByDelta(1);
          return;
        case 'k':
          e.preventDefault();
          focusRowByDelta(-1);
          return;
        case 'Enter': {
          const target = document.activeElement as HTMLElement | null;
          if (target && target.matches(ROW_SELECTOR)) {
            e.preventDefault();
            target.click();
          }
          return;
        }
        case '/': {
          e.preventDefault();
          const direct = document.querySelector<HTMLElement>('[data-filter-input]');
          const fallback = document.querySelector<HTMLElement>('[data-filter-bar] input,[data-filter-bar] select');
          (direct ?? fallback)?.focus();
          return;
        }
        case 't':
          cbRef.current.cycleTheme();
          return;
        case 'r':
          cbRef.current.refresh();
          return;
        case '?':
          cbRef.current.toggleCheatSheet();
          return;
        default:
          return;
      }
    }

    document.addEventListener('keydown', handle);
    return () => {
      document.removeEventListener('keydown', handle);
      clearChord();
    };
  }, []);
}
