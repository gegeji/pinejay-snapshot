import type { InboundEvent } from '../../shared/channels/adapter.js';
import {
  claimForLiveRouting,
  markCommitted,
  recordRouteFailure,
  type RoutingStatus,
} from '../../shared/db/inbound-journal.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import type { InboundStartupAdmission } from '../../shared/inbound/startup-admission.js';
import { trackInFlight } from '../../shared/inflight-registry.js';
import { log } from '../../shared/log.js';
import { isNetworkAvailable, nextDelayMs } from '../../shared/util/backoff.js';

export const INBOUND_ROUTE_ATTEMPT_CAP = 8;

const RETRY_BASE_MS = 15_000;

export interface InboundRouteFailure {
  readonly event: InboundEvent;
  readonly key: string;
  readonly owner: string;
  readonly from: RoutingStatus;
  readonly err: unknown;
}

export interface InboundRetry {
  routeFailed(failure: InboundRouteFailure): void;
}

export interface InboundRetryDependencies {
  readonly admission: InboundStartupAdmission;
  readonly route: (event: InboundEvent) => Promise<void>;
  readonly owner: string;
}

export function createInboundRetry(deps: InboundRetryDependencies): InboundRetry {
  function routeFailed(failure: InboundRouteFailure): void {
    const { event, key, owner, from, err } = failure;
    const outcome = recordRouteFailure(key, owner, from, err, INBOUND_ROUTE_ATTEMPT_CAP);
    if (!outcome) return;
    if (outcome.status === 'dead') {
      recordInboundDeadLetter(key, outcome.attempts, err);
      return;
    }
    const delayMs = nextDelayMs(outcome.attempts, { baseMs: RETRY_BASE_MS });
    log.warn('Inbound route failed; retrying', { key, attempts: outcome.attempts, delayMs, err });
    recordRuntimeEvent({
      severity: 'warn',
      summary: 'Inbound message routing failed; retry scheduled',
      detail: {
        kind: 'inbound.route-failed',
        channelType: event.channelType,
        idemKey: key,
        attempts: outcome.attempts,
        retryInMs: delayMs,
        error: errorMessage(err),
      },
    });
    schedule(event, key, outcome.attempts, delayMs);
  }

  function schedule(event: InboundEvent, key: string, attempts: number, delayMs: number): void {
    const timer = setTimeout(() => {
      void retry(event, key, attempts).catch((err) => log.error('Inbound retry failed', { key, err }));
    }, delayMs);
    timer.unref?.();
  }

  async function retry(event: InboundEvent, key: string, attempts: number): Promise<void> {
    if (!(await deps.admission.waitUntilReadyOrStopped())) return;
    if (!(await isNetworkAvailable())) {
      schedule(event, key, attempts, nextDelayMs(attempts, { baseMs: RETRY_BASE_MS }));
      return;
    }
    if (!claimForLiveRouting(key, deps.owner)) return;
    await trackInFlight(
      deps
        .route(event)
        .then(() => {
          if (markCommitted(key, deps.owner, 'received')) recordInboundRouteRecovered(event, key, attempts);
        })
        .catch((err) => routeFailed({ event, key, owner: deps.owner, from: 'received', err })),
    );
  }

  return { routeFailed };
}

export function recordInboundRouteRecovered(event: InboundEvent, idemKey: string, attempts: number): void {
  recordRuntimeEvent({
    severity: 'info',
    summary: 'Inbound message routed after retry',
    detail: { kind: 'inbound.route-recovered', channelType: event.channelType, idemKey, attempts },
  });
}

export function recordInboundDeadLetter(idemKey: string, attempts: number, err: unknown): void {
  log.error('Inbound message dead-lettered', { idemKey, attempts, err });
  recordRuntimeEvent({
    severity: 'error',
    summary: 'Inbound message dead-lettered (replay poison cap)',
    detail: { kind: 'inbound.replay-dead-letter', idemKey, attempts, error: errorMessage(err) },
  });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
