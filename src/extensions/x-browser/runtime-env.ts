import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import { extensionSlot } from '../../shared/contracts/host-install.js';

export const xBrowserSettings = extensionSlot<HostExtensionSettings>('x-browser');

const supplied = new Map<string, string>();

export function supplyXBrowserSettings(values: Readonly<Record<string, string>>): void {
  for (const [key, value] of Object.entries(values)) supplied.set(key, value);
}

export function xBrowserSetting(key: string): string | undefined {
  const own = xBrowserSettings.get().get(key, { source: 'process' });
  return own || supplied.get(key) || own;
}

export function xBrowserEnv(): NodeJS.ProcessEnv {
  const env = xBrowserSettings.get().processEnv();
  for (const [key, value] of supplied) if (!env[key]) env[key] = value;
  return env;
}

export function _testOnly_clearSuppliedXBrowserSettings(): void {
  supplied.clear();
}
