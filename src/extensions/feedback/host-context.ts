import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import { extensionSlot, type HostInstall } from '../../shared/contracts/host-install.js';

export interface FeedbackHostContext {
  readonly install: HostInstall;
  readonly settings: HostExtensionSettings;
}

export const feedbackHost = extensionSlot<FeedbackHostContext>('feedback');
