import { extensionSlot, type HostInstall } from '../../shared/contracts/host-install.js';

export const weatherInstall = extensionSlot<Pick<HostInstall, 'timezone'>>('weather-alerts');
