import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { setChannelRequestSettings } from './channel-approval.js';
import {
  channelApprovalResponseHandlerContribution,
  channelRequestPolicyContribution,
} from './channel-request-cards.js';
import { channelRequestsRoute } from './channel-requests-route.js';
import { bootstrapGuestAgent } from './guest-agent.js';
import { topicTemplates } from './templates.js';
import { wechatChInboundPolicy } from './wechat-ch.js';

export const logicalChannelSwitchHostExtension = defineHostExtension({
  id: 'logical-channel-switch',
  capabilities: ['agent'],
  setup(api) {
    api.registerChannelInboundPolicy(wechatChInboundPolicy);
    topicTemplates.set(() => api.logicalChannelTemplates());
    setChannelRequestSettings({
      timezone: () => api.install.timezone,
      panelOrigin: () => api.settings.get('NANOCLAW_DASHBOARD_PUBLIC_ORIGIN') ?? '',
    });
    api.addResponseHandlers(channelApprovalResponseHandlerContribution);
    api.addRouterPolicies(channelRequestPolicyContribution);
    api.registerBoardRoute(channelRequestsRoute);
    api.registerService({
      name: 'Guest agent',
      phase: 'prepare',
      failure: 'degrade',
      start() {
        bootstrapGuestAgent(api);
      },
    });
  },
});
