import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { agentToAgentDeliveryActionContribution } from './delivery-actions.js';
import { createAgentRouteDeliveryPolicy } from './delivery-policy.js';
import { agentToAgentHost } from './host-context.js';

export const agentToAgentHostExtension = defineHostExtension({
  id: 'agent-to-agent',
  capabilities: ['agent', 'sessions'],
  setup(api) {
    agentToAgentHost.set({ sessions: api.sessions, install: api.install });
    api.addDeliveryActions(agentToAgentDeliveryActionContribution);
    api.addDeliveryPolicy(
      createAgentRouteDeliveryPolicy({
        notify: (...args) => api.agent.notify(...args),
        peerOriginSession: (...args) => api.sessions.query.peerOriginSession(...args),
      }),
    );
  },
});
