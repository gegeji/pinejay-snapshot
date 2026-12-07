/**
 * `registerOutboundKind` and `registerChannelOutboundKind`: outbound message
 * kinds an extension settles itself or renders for a channel.
 *
 * Merge rule: exclusive per kind across both registrations. Delivery looks
 * the kind of a row up by name, so one kind has one owner.
 *
 * Errors: a failing handler or renderer is recorded and rethrown, which fails
 * that delivery attempt.
 */
import type { HostExtensionRegistrations } from '../../../shared/contracts/host-extension.js';
import { replayOf } from '../../../shared/contracts/shared/hook-categories.js';
import { installChannelOutboundKinds, installOutboundKinds } from '../../delivery/delivery.js';
import type { ApiPart, ExtensionScope } from '../extension-scope.js';
import { deliveryContext, rethrow, unique } from '../extension-scope.js';

export function outboundKindsApi(
  scope: ExtensionScope,
): ApiPart<'registerOutboundKind' | 'registerChannelOutboundKind'> {
  const { store } = scope;
  const claimed = (): string[] => [
    ...store.outboundKinds.map((entry) => entry.handler.kind),
    ...store.channelOutboundKinds.map((entry) => entry.kind.kind),
  ];
  return {
    registerOutboundKind: (handler) => {
      unique('outbound kind', claimed(), handler.kind);
      store.outboundKinds.push({
        extensionId: scope.id,
        handler: {
          kind: handler.kind,
          replay: replayOf(handler),
          handle: (row, context, withInboundDb) =>
            scope.call(
              `outbound-kind/${handler.kind}`,
              deliveryContext(row.id, context.sessionId, context.agentGroupId),
              false,
              () => handler.handle(row, context, withInboundDb),
              rethrow,
            ),
        },
      });
    },
    registerChannelOutboundKind: (kind) => {
      if (typeof kind.render !== 'function') throw new Error(`Invalid channel outbound kind in ${scope.id}`);
      unique('outbound kind', claimed(), kind.kind);
      store.channelOutboundKinds.push({
        extensionId: scope.id,
        kind: {
          kind: kind.kind,
          replay: replayOf(kind),
          skipChannelTypes: Object.freeze([...(kind.skipChannelTypes ?? [])]),
          render: (content, context) =>
            scope.call(
              `channel-outbound-kind/${kind.kind}`,
              deliveryContext(context.messageId, context.sessionId, context.agentGroupId),
              false,
              () => kind.render(content, context),
              rethrow,
            ),
        },
      });
    },
  };
}

export function installOutboundKindHooks(
  registrations: Pick<HostExtensionRegistrations, 'outboundKinds' | 'channelOutboundKinds'>,
): void {
  installOutboundKinds(registrations.outboundKinds.map((entry) => entry.handler));
  installChannelOutboundKinds(registrations.channelOutboundKinds.map((entry) => entry.kind));
}
