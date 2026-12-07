import type { HostAgentCapabilities, HostSessionCapabilities } from '../../shared/contracts/host-capabilities.js';
import { extensionSlot } from '../../shared/contracts/host-install.js';

export const schedulingHost = extensionSlot<{
  readonly agent: Pick<HostAgentCapabilities, 'runTask' | 'cancelTask' | 'pauseTask' | 'resumeTask' | 'updateTask'>;
  readonly sessions: Pick<
    HostSessionCapabilities,
    'query' | 'proposeSuggestedJob' | 'acceptSuggestedJob' | 'dismissSuggestedJob'
  >;
  readonly timezone: string;
}>('scheduling');
