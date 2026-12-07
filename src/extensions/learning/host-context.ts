import type {
  HostAgentCapabilities,
  HostLogicalChannelCapabilities,
  HostMessageCapabilities,
  HostSessionQueries,
} from '../../shared/contracts/host-capabilities.js';
import { extensionSlot, type HostInstall } from '../../shared/contracts/host-install.js';

export const learningInstall = extensionSlot<Pick<HostInstall, 'groupsDir'>>('learning');

export interface LearningHostCapabilities {
  readonly agent: Pick<HostAgentCapabilities, 'notify' | 'wake' | 'settlePendingMessages'>;
  readonly messages: Pick<HostMessageCapabilities, 'send' | 'editReplyMarkup'>;
  readonly logicalChannels: HostLogicalChannelCapabilities;
  readonly query: Pick<HostSessionQueries, 'inboundTurn' | 'processingClaimIds'>;
}

export const learningHost = extensionSlot<LearningHostCapabilities>('learning capabilities');
