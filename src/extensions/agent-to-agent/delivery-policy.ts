import type { DeliveryPolicy } from '../../shared/contracts/delivery-policy.js';
import { routeAgentMessage, type AgentRouteCapabilities } from './agent-route.js';

const AGENT_CHANNEL_TYPE = 'agent';

export function createAgentRouteDeliveryPolicy(capabilities: AgentRouteCapabilities): DeliveryPolicy {
  return {
    componentId: 'agent-to-agent',
    async afterContentParsed(input) {
      const { message, session } = input;
      if (message.channel_type !== AGENT_CHANNEL_TYPE) return { decision: 'continue', ...input };
      await routeAgentMessage(
        {
          id: message.id,
          platform_id: message.platform_id,
          content: JSON.stringify(message.content),
          in_reply_to: message.in_reply_to,
        },
        session,
        capabilities,
      );
      return {
        decision: 'skip',
        message,
        state: input.state,
        platformMessageId: null,
        visible: true,
        capture: 'bypass',
      };
    },
    afterDestinationAuthorized: async (input) => ({ decision: 'continue', ...input }),
    beforeChannelSend: async (input) => ({ decision: 'continue', ...input }),
    completeAttempt: async () => {},
  };
}
