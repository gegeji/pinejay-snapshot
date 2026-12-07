import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import { extensionSlot, type HostInstall } from '../../shared/contracts/host-install.js';

export interface TtsHost {
  readonly settings: HostExtensionSettings;
  readonly install: HostInstall;
}

export const ttsHost = extensionSlot<TtsHost>('tts');
