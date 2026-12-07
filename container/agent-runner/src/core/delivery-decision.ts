import type { ProviderEvent } from '../shared/providers/types.js';

interface TurnDeliveryBaseSnapshot {
  suppressNow: boolean;
  hasFirstOutboundId: boolean;
  hasVisibleOutboundSinceTurnStart: boolean;
  lastErrorMessage: string | null;
}

export interface ResultDeliverySnapshot extends TurnDeliveryBaseSnapshot {
  visibleRowsFirstId: string | null;
  extensionSuppression: { owner: string; reason: string } | null;
  duplicateOutboundId: string | null;
}

export interface PostLoopNoticeSnapshot extends TurnDeliveryBaseSnapshot {
  failureNoticeSent: boolean;
}

export type DeliveryDecision =
  | { kind: 'deliver-error-verbatim'; text: string }
  | { kind: 'suppress-by-extension'; firstOutboundId: string | null; owner: string; reason: string }
  | { kind: 'dedupe-outbound'; firstOutboundId: string }
  | { kind: 'dispatch'; text: string }
  | { kind: 'silent'; text: string }
  | { kind: 'empty-turn-notice'; detail: string }
  | { kind: 'none' };

export type PostLoopNoticeDecision = Extract<DeliveryDecision, { kind: 'empty-turn-notice' | 'none' }>;

export function decideResultDelivery(
  snapshot: ResultDeliverySnapshot,
  event: Extract<ProviderEvent, { type: 'result' }>,
): DeliveryDecision {
  const { suppressNow } = snapshot;

  if (event.isError && event.text && !suppressNow) {
    return { kind: 'deliver-error-verbatim', text: event.text };
  }

  if (event.text && !suppressNow) {
    if (snapshot.extensionSuppression) {
      return {
        kind: 'suppress-by-extension',
        firstOutboundId: snapshot.visibleRowsFirstId,
        owner: snapshot.extensionSuppression.owner,
        reason: snapshot.extensionSuppression.reason,
      };
    }
    if (snapshot.duplicateOutboundId) {
      return { kind: 'dedupe-outbound', firstOutboundId: snapshot.duplicateOutboundId };
    }
    return { kind: 'dispatch', text: event.text };
  }

  if (event.text && suppressNow) {
    return { kind: 'silent', text: event.text };
  }

  if (!event.text && !suppressNow && !snapshot.hasFirstOutboundId && !snapshot.hasVisibleOutboundSinceTurnStart) {
    return { kind: 'empty-turn-notice', detail: snapshot.lastErrorMessage ?? 'the model returned no output' };
  }

  return { kind: 'none' };
}

export function decidePostLoopNotice(snapshot: PostLoopNoticeSnapshot): PostLoopNoticeDecision {
  if (
    !snapshot.hasFirstOutboundId &&
    !snapshot.failureNoticeSent &&
    snapshot.lastErrorMessage !== null &&
    !snapshot.suppressNow &&
    !snapshot.hasVisibleOutboundSinceTurnStart
  ) {
    return { kind: 'empty-turn-notice', detail: snapshot.lastErrorMessage };
  }
  return { kind: 'none' };
}
