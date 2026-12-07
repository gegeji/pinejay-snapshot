import type { HostExtensionCapabilities } from '../../shared/contracts/host-capabilities.js';
import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import { extensionSlot, type HostInstall } from '../../shared/contracts/host-install.js';

export type ChronicleHostCapabilities = Pick<
  HostExtensionCapabilities,
  'agent' | 'messages' | 'models' | 'sessions' | 'state'
>;

let bound: ChronicleHostCapabilities | null = null;

export function bindChronicleHost(host: ChronicleHostCapabilities): void {
  bound = host;
}

export function chronicleHost(): ChronicleHostCapabilities {
  if (!bound) throw new Error('Chronicle Host capabilities are not bound');
  return bound;
}

export const chronicleConfig = extensionSlot<{ install: HostInstall; settings: HostExtensionSettings }>(
  'Chronicle configuration',
);

export function chronicleRunRuntime(provider: string): { runtimeRouteId: string } {
  return { runtimeRouteId: provider === 'codex' ? 'primary' : 'claude-session' };
}
