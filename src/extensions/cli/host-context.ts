import type { HostContainerCapabilities } from '../../shared/contracts/host-capabilities.js';
import { extensionSlot } from '../../shared/contracts/host-install.js';

export const cliHost = extensionSlot<{ readonly containers: HostContainerCapabilities }>('cli');
