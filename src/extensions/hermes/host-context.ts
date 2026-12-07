import path from 'node:path';

import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import { extensionSlot, type HostInstall } from '../../shared/contracts/host-install.js';

export interface HermesHostContext {
  readonly install: HostInstall;
  readonly settings: HostExtensionSettings;
}

export const hermesHost = extensionSlot<HermesHostContext>('hermes');

export function hermesStateDir(install: HostInstall): string {
  return path.join(install.dataDir, 'hermes');
}

export function hermesGroupDir(install: HostInstall): string {
  return path.resolve(install.groupsDir, 'hermes_agent');
}
