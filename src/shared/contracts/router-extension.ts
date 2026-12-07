import type { InboundEvent } from '../channels/adapter.js';
import type { AgentGroup, Session } from '../types.js';

export interface InterceptorDeliveryAddress {
  platformId: string;
  channelType: string;
  threadId: string | null;
}

export type InterceptorBranch = 'reply-target' | 'logical-channel' | 'fan-out';

export const INTERCEPTOR_BRANCHES: readonly InterceptorBranch[] = ['reply-target', 'logical-channel', 'fan-out'];

export const DEFAULT_INTERCEPTOR_BRANCHES: readonly InterceptorBranch[] = ['reply-target'];

interface InboundInterceptorContextBase {
  agentGroup: AgentGroup;
  event: InboundEvent;
  text: string;
  userId: string | null;
  quotedPlatformMessageId: string | null;
  deliveryAddress: InterceptorDeliveryAddress;
}

export type InboundInterceptorContext =
  | (InboundInterceptorContextBase & { branch: 'reply-target'; session: Session })
  | (InboundInterceptorContextBase & { branch: 'logical-channel' | 'fan-out'; session: null });

export interface InterceptorTaskDelivery {
  kind: string;
  prompt: string;
  content: Record<string, unknown>;
  turnText: string;
  logContext?: Record<string, unknown>;
}

/**
 * An interceptor claims a message, claims it and asks for a task delivery, or
 * declines.
 *
 * The router runs interceptors in the composed order and acts on the first
 * claim, exactly as the inline call did. A claim means the agent is not woken
 * with the original message. An interceptor that throws is recorded and
 * counts as declining, so the message still reaches the agent.
 */
export type InboundInterceptorResult = { handled: false } | { handled: true; deliverTask?: InterceptorTaskDelivery };

export type InboundInterceptorFn = (ctx: InboundInterceptorContext) => Promise<InboundInterceptorResult>;

export interface NamedInboundInterceptor {
  name: string;
  branches?: readonly InterceptorBranch[];
  intercept: InboundInterceptorFn;
}

export interface RouterExtensionContribution {
  componentId: string;
  interceptors?: readonly NamedInboundInterceptor[];
}

export interface RouterExtensions {
  interceptors: readonly (NamedInboundInterceptor & {
    componentId: string;
    branches: readonly InterceptorBranch[];
  })[];
}
