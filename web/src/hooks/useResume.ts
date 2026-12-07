import { useEffect, useRef } from 'react';

export type ResumeReason = 'visible' | 'online' | 'pageshow';

type ResumeListener = (reason: ResumeReason) => void;

const listeners = new Set<ResumeListener>();

const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

function emit(reason: ResumeReason): void {
  if (isHidden()) return;
  for (const listener of [...listeners]) listener(reason);
}

const onVisibility = () => emit('visible');
const onOnline = () => emit('online');
const onPageShow = (event: Event) => {
  if ((event as PageTransitionEvent).persisted) emit('pageshow');
};

export function subscribeResume(listener: ResumeListener): () => void {
  if (typeof window === 'undefined') return () => {};
  if (listeners.size === 0) {
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onOnline);
    window.addEventListener('pageshow', onPageShow);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('pageshow', onPageShow);
    }
  };
}

export function useResume(onResume: (reason: ResumeReason) => void, enabled = true): void {
  const ref = useRef(onResume);
  ref.current = onResume;
  useEffect(() => {
    if (!enabled) return;
    return subscribeResume((reason) => ref.current(reason));
  }, [enabled]);
}
