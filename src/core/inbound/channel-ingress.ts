import type { ChannelAdapter, ChannelSetup, InboundEvent, InboundMessage } from '../../shared/channels/adapter.js';
import type { ResponseDisposition, ResponsePayload } from '../../shared/contracts/response-handler.js';
import {
  claimForLiveRouting,
  idemKey,
  markCommitted,
  recordCommittedObservation,
  recordObserved,
  releaseLiveRoutingClaim,
  updateObservedPayload,
  updateUnclaimedObservedPayload,
} from '../../shared/db/inbound-journal.js';
import { getMessagingGroupByPlatform, updateMessagingGroup } from '../../shared/db/messaging-groups.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { trackInFlight } from '../../shared/inflight-registry.js';
import { log } from '../../shared/log.js';
import { consumeInboundAtomically } from '../../shared/inbound/consume-inbound-atomically.js';
import { removeSpooledObservation, spoolObservation } from './journal-spool.js';
import { createInboundRetry, type InboundRetry } from './inbound-retry.js';
import type { InboundStartupAdmission } from '../../shared/inbound/startup-admission.js';

export interface ChannelIngressDependencies {
  readonly admission: InboundStartupAdmission;
  readonly route: (event: InboundEvent) => Promise<void>;
  readonly runTransaction: <T>(work: () => T) => T;
  readonly dispatchResponse: (payload: ResponsePayload) => Promise<Exclude<ResponseDisposition, 'unclaimed'>>;
}

export interface ChannelIngress {
  setupChannelAdapter(adapter: ChannelAdapter): ChannelSetup;
  ingestInbound(event: InboundEvent, source: string): Promise<void>;
  readonly retry: InboundRetry;
}

const LIVE_INGEST_OWNER = `live:${process.pid}:${new Date().toISOString()}`;

function recordObservedSafe(event: InboundEvent): ReturnType<typeof recordObserved> {
  try {
    return recordObserved(event);
  } catch {
    return recordObserved(event);
  }
}

interface InboundObservation {
  status: string;
  durable: boolean;
  fresh: boolean;
  spooled: boolean;
}

function recordInboundObservation(event: InboundEvent, source: string): InboundObservation {
  const key = idemKey(event);
  try {
    const result = recordObservedSafe(event);
    return { status: result.status, durable: true, fresh: result.fresh, spooled: false };
  } catch (err) {
    const spooled = spoolObservation(event);
    log.error('Inbound journal write failed — message at risk', { source, key, spooled, err });
    recordRuntimeEvent({
      severity: 'critical',
      summary: 'Inbound journal write failed',
      detail: {
        kind: 'inbound.journal-write-failed',
        channelType: event.channelType,
        platformMessageId: event.message.id,
        idemKey: key,
        spooled,
        error: err instanceof Error ? err.message : String(err),
      },
    });
    return { status: 'received', durable: false, fresh: false, spooled };
  }
}

function inboundEvent(
  adapter: ChannelAdapter,
  platformId: string,
  threadId: string | null,
  message: InboundMessage,
): InboundEvent {
  return {
    channelType: adapter.channelType,
    platformId,
    threadId,
    message: {
      id: message.id,
      kind: message.kind,
      content: JSON.stringify(message.content),
      timestamp: message.timestamp,
      isMention: message.isMention,
      replayDisposition: message.replayDisposition,
    },
  };
}

export function createChannelIngress(deps: ChannelIngressDependencies): ChannelIngress {
  const { admission } = deps;
  const retry = createInboundRetry({ admission, route: deps.route, owner: LIVE_INGEST_OWNER });
  const atomicInboundConsumeDependencies = {
    runTransaction: deps.runTransaction,
    recordObserved,
    claimForLiveRouting,
    releaseLiveRoutingClaim,
    markCommitted,
    idemKey,
  };

  async function ingestInbound(event: InboundEvent, source: string): Promise<void> {
    const key = idemKey(event);
    const observation = recordInboundObservation(event, source);
    if (!(await admission.waitUntilReadyOrStopped())) return;
    if (observation.status !== 'received') return;
    const owner = LIVE_INGEST_OWNER;
    if (observation.durable && !claimForLiveRouting(key, owner)) return;
    if (observation.durable) updateObservedPayload(event, owner);
    await trackInFlight(
      deps
        .route(event)
        .then(() => {
          if (observation.durable) markCommitted(key, owner, 'received');
          else if (observation.spooled) removeSpooledObservation(event);
        })
        .catch((err) => {
          log.error('Failed to route inbound message', { source, key, err });
          if (observation.durable) retry.routeFailed({ event, key, owner, from: 'received', err });
        }),
    );
  }

  function setupChannelAdapter(adapter: ChannelAdapter): ChannelSetup {
    return {
      onInboundObserved(platformId, threadId, message) {
        const event = inboundEvent(adapter, platformId, threadId, message);
        const observation = recordInboundObservation(event, `${adapter.channelType}:early-receipt`);
        if (observation.durable && !observation.fresh && observation.status === 'received') {
          updateUnclaimedObservedPayload(event);
        }
      },
      consumeInboundAtomically(platformId, threadId, message, consume) {
        return consumeInboundAtomically(
          inboundEvent(adapter, platformId, threadId, message),
          consume,
          atomicInboundConsumeDependencies,
        );
      },
      waitForHostReady() {
        return admission.waitUntilReadyOrStopped();
      },
      completeInboundWithoutRouting(platformId, threadId, message) {
        const event = inboundEvent(adapter, platformId, threadId, message);
        try {
          recordCommittedObservation(event);
        } catch {
          recordCommittedObservation(event);
        }
      },
      onInbound(platformId, threadId, message) {
        return ingestInbound(inboundEvent(adapter, platformId, threadId, message), adapter.channelType);
      },
      onInboundEvent(event) {
        return ingestInbound(event, `${adapter.channelType}->${event.channelType}`);
      },
      trackWork(work) {
        return trackInFlight(work);
      },
      onMetadata(platformId, name, isGroup) {
        void trackInFlight(
          admission.waitUntilReadyOrStopped().then((ready) => {
            if (!ready) return;
            log.info('Channel metadata discovered', {
              channelType: adapter.channelType,
              platformId,
              name,
              isGroup,
            });
            const existing = getMessagingGroupByPlatform(adapter.channelType, platformId);
            if (!existing) return;
            const updates: Parameters<typeof updateMessagingGroup>[1] = {};
            if (typeof isGroup === 'boolean' && existing.is_group !== (isGroup ? 1 : 0)) {
              updates.is_group = isGroup ? 1 : 0;
            }
            if (typeof name === 'string' && name && existing.name !== name) {
              updates.name = name;
            }
            if (Object.keys(updates).length > 0) {
              updateMessagingGroup(existing.id, updates);
            }
          }),
        ).catch((err) => log.warn('Channel metadata update failed', { err, channelType: adapter.channelType }));
      },
      onAction(questionId, selectedOption, userId) {
        return trackInFlight(
          admission.waitUntilReadyOrStopped().then((ready) => {
            if (!ready) return 'claimed-without-ack' as const;
            return deps.dispatchResponse({
              questionId,
              value: selectedOption,
              userId,
              channelType: adapter.channelType,
              platformId: '',
              threadId: null,
            });
          }),
        );
      },
    };
  }

  return { setupChannelAdapter, ingestInbound, retry };
}
