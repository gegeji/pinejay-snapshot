export interface NonOverlappingPeriodicTaskOptions {
  intervalMs: number;
  runImmediately: boolean;
  unrefTimer?: boolean;
  tick: () => Promise<void>;
}

export interface NonOverlappingPeriodicTask {
  start(): boolean;
  isRunning(): boolean;
  isStopped(): boolean;
  stop(): Promise<void>;
}

export function createNonOverlappingPeriodicTask(
  options: NonOverlappingPeriodicTaskOptions,
): NonOverlappingPeriodicTask {
  if (!Number.isFinite(options.intervalMs) || options.intervalMs <= 0) {
    throw new Error(`Periodic task interval must be positive, got ${options.intervalMs}`);
  }

  let state: 'stopped' | 'running' | 'stopping' = 'stopped';
  let timer: ReturnType<typeof setInterval> | null = null;
  let tickInFlight: Promise<void> | null = null;
  let stopPromise: Promise<void> = Promise.resolve();

  const beginTick = (): void => {
    if (state !== 'running' || tickInFlight !== null) return;

    let tickResult: Promise<void>;
    try {
      tickResult = options.tick();
    } catch (err) {
      tickResult = Promise.reject(err);
    }

    const trackedTick = tickResult.finally(() => {
      if (tickInFlight === trackedTick) tickInFlight = null;
    });
    void trackedTick.catch(() => undefined);
    tickInFlight = trackedTick;
  };

  return {
    start(): boolean {
      if (state !== 'stopped') return false;
      state = 'running';

      if (options.runImmediately) beginTick();
      timer = setInterval(beginTick, options.intervalMs);
      if (options.unrefTimer) timer.unref?.();
      return true;
    },

    isRunning(): boolean {
      return state === 'running';
    },

    isStopped(): boolean {
      return state === 'stopped';
    },

    stop(): Promise<void> {
      if (state !== 'running') return stopPromise;

      state = 'stopping';
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }

      const pendingTick = tickInFlight;
      const thisStop = (pendingTick ?? Promise.resolve()).finally(() => {
        if (stopPromise === thisStop) state = 'stopped';
      });
      stopPromise = thisStop;
      return thisStop;
    },
  };
}
