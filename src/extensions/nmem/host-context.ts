import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import { extensionSlot } from '../../shared/contracts/host-install.js';

export const nmemSettings = extensionSlot<HostExtensionSettings>('nmem');

export function nmemServerContainer(settings: HostExtensionSettings): string {
  return settings.get('NMEM_SERVER_CONTAINER', { source: 'process' }) || 'nowledge-mem';
}
