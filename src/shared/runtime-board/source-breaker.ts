export const BREAKER_FAILURES = 3;
export const BREAKER_COOLDOWN_MS = 5 * 60_000;
const PROBE_LEASE_MS = 30_000;

interface Circuit {
  failures: number;
  blockedUntil: number;
}

const circuits = new Map<string, Circuit>();

export function noteSourceOutcome(source: string, failed: boolean, nowMs: number = Date.now()): void {
  if (!failed) {
    circuits.delete(source);
    return;
  }
  const circuit = circuits.get(source) ?? { failures: 0, blockedUntil: 0 };
  circuit.failures += 1;
  if (circuit.failures >= BREAKER_FAILURES) circuit.blockedUntil = nowMs + BREAKER_COOLDOWN_MS;
  circuits.set(source, circuit);
}

export function shouldSkipSource(source: string, nowMs: number = Date.now()): boolean {
  const circuit = circuits.get(source);
  if (!circuit || circuit.failures < BREAKER_FAILURES) return false;
  if (nowMs < circuit.blockedUntil) return true;
  circuit.blockedUntil = nowMs + PROBE_LEASE_MS;
  return false;
}

export function resetSourceBreakers(): void {
  circuits.clear();
}
