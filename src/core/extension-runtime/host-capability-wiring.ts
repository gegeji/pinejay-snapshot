import { editDeliveredReplyMarkup } from '../channels/reply-markup.js';
import { injectLogicalChannelInbound } from '../inbound/logical-channel-inject.js';
import { buildAgentGroupImage } from '../container/container-runner.js';
import { createHostModelCapabilities } from '../host-model/host-model.js';
import { restartAgentGroupContainers, restartSessionContainer } from '../container/container-restart.js';
import type { HostCapabilityDependencies } from '../../shared/extension-host/host-capabilities.js';
import { builtInHostRegistrations } from './built-in-registrations.js';

export function hostCapabilityWiring(): Required<
  Pick<
    HostCapabilityDependencies,
    'containers' | 'suggestedJobs' | 'models' | 'logicalChannelInbound' | 'editReplyMarkup'
  >
> {
  return {
    models: createHostModelCapabilities(),
    containers: {
      buildGroupImage: (agentGroupId) => buildAgentGroupImage(agentGroupId),
      restartGroup: (agentGroupId, reason, wakeMessage) =>
        restartAgentGroupContainers(agentGroupId, reason, wakeMessage),
      restartSession: (agentGroupId, sessionId, reason, wakeMessage) =>
        restartSessionContainer(agentGroupId, sessionId, reason, wakeMessage),
    },
    suggestedJobs: builtInHostRegistrations.suggestedJobStore,
    logicalChannelInbound: injectLogicalChannelInbound,
    editReplyMarkup: (route, platformMessageId, markup) => editDeliveredReplyMarkup(route, platformMessageId, markup),
  };
}
