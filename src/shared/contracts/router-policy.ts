import type { InboundEvent } from '../channels/adapter.js';
import type { MessagingGroup } from '../types.js';

export type ChannelRequestGateFn = (mg: MessagingGroup, event: InboundEvent) => Promise<void>;

export type LogicalChannelRequestNotAskedReason =
  | 'no-logical-channels'
  | 'no-approver'
  | 'no-dm-channel'
  | 'no-delivery-adapter'
  | 'delivery-failed'
  | 'unsupported-thread';

export type LogicalChannelRequestOutcome =
  { status: 'asked' } | { status: 'pending' } | { status: 'not-asked'; reason: LogicalChannelRequestNotAskedReason };

/**
 * Logical-channel binding policy. Runs when a physical endpoint is already
 * migrated to logical channels but the incoming thread is unbound.
 *
 * Deliberately separate from the channel-request policy: that legacy flow
 * writes `messaging_group_agents`, which is forbidden once any endpoint has
 * logical channel bindings.
 * The router reads the outcome to tell onboarding (an owner was or already is
 * being asked) from a lost message; a throw counts as `not-asked`.
 * Absent: no binding card is sent.
 */
export type LogicalChannelRequestGateFn = (
  mg: MessagingGroup,
  event: InboundEvent,
  mode?: 'initial' | 'manage',
) => Promise<LogicalChannelRequestOutcome>;

export interface RouterPolicies {
  channelRequestGate?: ChannelRequestGateFn;
  logicalChannelRequestGate?: LogicalChannelRequestGateFn;
}

export type RouterPolicyName = keyof RouterPolicies;

/**
 * A component's router policies, as ordinary exported data.
 *
 * Each slot is exclusive: two components offering the same policy is a startup
 * failure, not a last-writer-wins overwrite.
 */
export interface RouterPolicyContribution {
  componentId: string;
  policies: RouterPolicies;
}
