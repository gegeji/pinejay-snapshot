import type { HostSessionCapabilities } from '../../shared/contracts/host-capabilities.js';
import { extensionSlot, type HostInstall } from '../../shared/contracts/host-install.js';

export const agentToAgentHost = extensionSlot<{
  readonly sessions: Pick<HostSessionCapabilities, 'query'>;
  readonly install: Pick<HostInstall, 'groupsDir'>;
}>('agent-to-agent');
