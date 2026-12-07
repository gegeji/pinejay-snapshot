import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import { extensionSlot } from '../../shared/contracts/host-install.js';

export const videoTranscriptionSettings = extensionSlot<HostExtensionSettings>('video-transcription');
