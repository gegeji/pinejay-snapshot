import type { DeliveryActionContribution } from '../../shared/contracts/delivery-action.js';
import { handleAddMcpServer, handleInstallPackages } from './request.js';

export const selfModDeliveryActionContribution: DeliveryActionContribution = {
  componentId: 'module:self-mod',
  actions: [
    { action: 'install_packages', handler: handleInstallPackages },
    { action: 'add_mcp_server', handler: handleAddMcpServer },
  ],
};
