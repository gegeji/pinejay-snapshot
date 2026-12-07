import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import { supplyXBrowserSettings } from '../x-browser/runtime-env.js';

export const FEED_RUNTIME_ENV_KEYS = [
  'NANOCLAW_X_USER_DATA_DIR',
  'NANOCLAW_X_STORAGE_STATE',
  'NANOCLAW_X_HEADLESS',
  'NANOCLAW_X_BROWSER_CHANNEL',
  'NANOCLAW_X_TIMEOUT_MS',
  'NANOCLAW_X_INITIAL_RESPONSE_TIMEOUT_MS',
  'NANOCLAW_X_MAX_SCROLLS',
] as const;

export function loadFeedRuntimeEnv(settings: Pick<HostExtensionSettings, 'get'>): string[] {
  const values: Record<string, string> = {};
  for (const key of FEED_RUNTIME_ENV_KEYS) {
    const value = settings.get(key);
    if (!value || settings.get(key, { source: 'process' })) continue;
    values[key] = value;
  }
  supplyXBrowserSettings(values);
  return Object.keys(values);
}
