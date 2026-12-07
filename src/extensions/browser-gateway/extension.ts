import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { browserGatewayApprovalContribution } from './approval.js';
import { browserGatewaySettings } from './host-context.js';
import { createBrowserGatewayHttpHandler } from './http-server.js';

export const browserGatewayHostExtension = defineHostExtension({
  id: 'browser-gateway',
  setup(api) {
    browserGatewaySettings.set(api.settings);
    api.addApprovalActions(browserGatewayApprovalContribution);
    api.registerContainerService({
      name: 'browser gateway',
      pathPrefix: '/browser-gateway',
      urlEnv: 'NANOCLAW_HOST_BROWSER_GATEWAY_URL',
      bearerEnv: 'NANOCLAW_BROWSER_GATEWAY_BEARER',
      createHandler: ({ resolveBearerIdentity }) => createBrowserGatewayHttpHandler({ resolveBearerIdentity }),
    });
  },
});
