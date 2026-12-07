import type { AtomicInboundConsumeOutcome, InboundEvent } from '../channels/adapter.js';

export interface AtomicInboundConsumeDependencies {
  runTransaction<T>(work: () => T): T;
  recordObserved(event: InboundEvent): void;
  claimForLiveRouting(key: string, owner: string): boolean;
  releaseLiveRoutingClaim(key: string, owner: string): boolean;
  markCommitted(key: string, owner: string, from: 'received'): boolean;
  idemKey(event: InboundEvent): string;
}

export function consumeInboundAtomically<T extends AtomicInboundConsumeOutcome>(
  event: InboundEvent,
  consume: () => T,
  dependencies: AtomicInboundConsumeDependencies,
): T | { kind: 'already-consumed' } {
  return dependencies.runTransaction(() => {
    const key = dependencies.idemKey(event);
    const owner = `adapter-local:${key}`;
    dependencies.recordObserved(event);
    if (!dependencies.claimForLiveRouting(key, owner)) return { kind: 'already-consumed' };
    const outcome = consume();
    if (outcome.kind !== 'not-intercepted') {
      if (!dependencies.markCommitted(key, owner, 'received')) {
        throw new Error(`Adapter-local inbound claim lost before commit: ${key}`);
      }
    } else if (!dependencies.releaseLiveRoutingClaim(key, owner)) {
      throw new Error(`Adapter-local inbound claim lost before release: ${key}`);
    }
    return outcome;
  });
}
