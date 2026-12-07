const inflight = new Set<Promise<unknown>>();

export function trackInFlight<T>(p: Promise<T>): Promise<T> {
  inflight.add(p);
  void p.then(
    () => inflight.delete(p),
    () => inflight.delete(p),
  );
  return p;
}

export function inFlightSize(): number {
  return inflight.size;
}

export async function drainInFlight(timeoutMs: number): Promise<{ drained: boolean; remaining: number }> {
  const deadlineAt = Date.now() + Math.max(0, timeoutMs);
  while (inflight.size > 0) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return { drained: false, remaining: inflight.size };

    const snapshot = [...inflight];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), remainingMs);
    });
    const settled = Promise.allSettled(snapshot).then(() => 'settled' as const);
    const outcome = await Promise.race([settled, timeout]);
    if (timer) clearTimeout(timer);
    if (outcome === 'timeout') return { drained: false, remaining: inflight.size };
  }
  return { drained: true, remaining: 0 };
}
