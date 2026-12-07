import { extensionSlot, type HostInstall } from '../../shared/contracts/host-install.js';

export type QaTemplateInstall = Pick<HostInstall, 'groupsDir' | 'knowledgeBasePath' | 'knowledgeBaseMountScope'>;

export const qaTemplateHost = extensionSlot<QaTemplateInstall>('qa-template');
