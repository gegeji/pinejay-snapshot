import { useEffect, useRef } from 'react';
import { useDocumentVisible } from './useDocumentVisible.js';
import { useResume } from './useResume.js';

export interface UsePollingOptions {
  enabled?: boolean;
}

export function usePolling(poll: () => void, intervalMs: number, options: UsePollingOptions = {}): void {
  const { enabled = true } = options;
  const visible = useDocumentVisible();
  const pollRef = useRef(poll);
  pollRef.current = poll;

  useResume(() => pollRef.current(), enabled && intervalMs > 0);

  useEffect(() => {
    if (!enabled || !visible || intervalMs <= 0) return;
    const timer = window.setInterval(() => pollRef.current(), intervalMs);
    return () => window.clearInterval(timer);
  }, [enabled, intervalMs, visible]);
}
