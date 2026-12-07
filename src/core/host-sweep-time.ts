const HOST_TIMER_LAG_MIN_MS = 1_000;
const HOST_TIMER_SUSPECTED_SUSPEND_MS = 30_000;

export type HostUnobservedInterval = Readonly<{ startMs: number; endMs: number }>;

type ObservableAge = {
  ageMs: number;
  wallClockAgeMs: number;
  unobservedMs: number;
};

export function observableAgeMs(
  now: number,
  startedAtMs: number,
  unobservedIntervals: readonly HostUnobservedInterval[] = [],
): ObservableAge {
  const wallClockAgeMs = Math.max(0, now - startedAtMs);
  const overlaps = unobservedIntervals
    .map((interval) => ({
      startMs: Math.max(startedAtMs, interval.startMs),
      endMs: Math.min(now, interval.endMs),
    }))
    .filter((interval) => Number.isFinite(interval.startMs) && Number.isFinite(interval.endMs))
    .filter((interval) => interval.endMs > interval.startMs)
    .sort((a, b) => a.startMs - b.startMs);

  let unobservedMs = 0;
  let coveredUntil = Number.NEGATIVE_INFINITY;
  for (const interval of overlaps) {
    const uncoveredStart = Math.max(interval.startMs, coveredUntil);
    if (interval.endMs > uncoveredStart) unobservedMs += interval.endMs - uncoveredStart;
    coveredUntil = Math.max(coveredUntil, interval.endMs);
  }
  unobservedMs = Math.min(wallClockAgeMs, unobservedMs);
  return {
    ageMs: wallClockAgeMs - unobservedMs,
    wallClockAgeMs,
    unobservedMs,
  };
}

export function detectHostUnobservedInterval(
  scheduledAtMs: number,
  dueAtMs: number,
  callbackStartedAtMs: number,
): HostUnobservedInterval | null {
  const timerLagMs = callbackStartedAtMs - dueAtMs;
  if (
    !Number.isFinite(scheduledAtMs) ||
    !Number.isFinite(dueAtMs) ||
    !Number.isFinite(callbackStartedAtMs) ||
    timerLagMs < HOST_TIMER_LAG_MIN_MS
  ) {
    return null;
  }
  const startMs =
    timerLagMs >= HOST_TIMER_SUSPECTED_SUSPEND_MS ? Math.min(scheduledAtMs, callbackStartedAtMs) : dueAtMs;
  return { startMs, endMs: callbackStartedAtMs };
}

export type SweepStep = { step: string; ms: number };

const SWEEP_SLOW_EVENT_MS = 500;
const SWEEP_SLOW_EVENT_STEPS = 5;

export function slowSweepDetail(totalMs: number, steps: readonly SweepStep[]) {
  if (totalMs < SWEEP_SLOW_EVENT_MS) return null;
  return {
    kind: 'host.sweep-slow' as const,
    totalMs,
    slowest: [...steps].sort((a, b) => b.ms - a.ms).slice(0, SWEEP_SLOW_EVENT_STEPS),
  };
}

const EVENT_LOOP_PROBE_MS = 100;
const EVENT_LOOP_STALL_MS = 300;

export function eventLoopStallDetail(lagMs: number, active: readonly string[]) {
  if (lagMs < EVENT_LOOP_STALL_MS) return null;
  return { kind: 'host.event-loop-stall' as const, lagMs, active: [...active] };
}

export class SweepActivity {
  private inFlight = new Set<string>();
  private touched = new Set<string>();
  private atLastProbe: string[] = [];
  begin(name: string): void {
    this.inFlight.add(name);
    this.touched.add(name);
  }
  end(name: string): void {
    this.inFlight.delete(name);
  }
  drain(): string[] {
    const active = new Set([...this.atLastProbe, ...this.touched, ...this.inFlight]);
    this.atLastProbe = [...this.inFlight];
    this.touched.clear();
    return [...active].sort();
  }
}

export function watchEventLoop(onLag: (lagMs: number) => void): () => void {
  let expected = Date.now() + EVENT_LOOP_PROBE_MS;
  const timer = setInterval(() => {
    const now = Date.now();
    onLag(now - expected);
    expected = now + EVENT_LOOP_PROBE_MS;
  }, EVENT_LOOP_PROBE_MS);
  timer.unref();
  return () => clearInterval(timer);
}
