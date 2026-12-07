import type { ApprovalActionContribution } from '../../shared/contracts/approval-handler.js';
import { applyAddMcpServer, applyInstallPackages } from './apply.js';

export const selfModApprovalContribution: ApprovalActionContribution = Object.freeze({
  componentId: 'module:self-mod',
  actions: Object.freeze([
    { action: 'install_packages', handle: applyInstallPackages, handledValues: ['approve'] },
    { action: 'add_mcp_server', handle: applyAddMcpServer, handledValues: ['approve'] },
  ]),
});
