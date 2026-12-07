import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { cliApprovalContribution } from './approval-action.js';
import { createCliDeliveryActionContribution } from './delivery-action.js';
import { cliHost } from './host-context.js';
import { panelCredentialCommands } from './panel-credentials.js';
import { cliResources } from './resources/index.js';

export const cliHostExtension = defineHostExtension({
  id: 'cli',
  capabilities: ['agent', 'containers'],
  setup(api) {
    cliHost.set({ containers: api.containers });
    for (const resource of cliResources) api.registerCliResource(resource);
    for (const command of panelCredentialCommands()) api.registerCliCommand(command);
    api.addApprovalActions(cliApprovalContribution);
    api.addDeliveryActions(createCliDeliveryActionContribution(api.agent.notify));
  },
});
