import type { DeliveryAddress, InboundEvent } from '../channels/adapter.js';
import type { AgentGroup, MessagingGroup, Session } from '../types.js';

export interface HostCommandContext {
  readonly command: string;
  readonly args: string;
  readonly agentGroup: AgentGroup;
  readonly messagingGroup: MessagingGroup;
  readonly event: InboundEvent;
  readonly userId: string | null;
  readonly deliveryAddress: DeliveryAddress;
  session(): Session;
  reply(text: string, idPrefix: string): void;
}

export interface HostCommand {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly adminOnly: boolean;
  readonly scope?: 'agent-group' | 'messaging-group';
  readonly handle: (context: HostCommandContext) => void | Promise<void>;
}
