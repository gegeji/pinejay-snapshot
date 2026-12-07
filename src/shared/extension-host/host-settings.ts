/**
 * The configuration reader behind `api.settings`.
 *
 * The Host never loads the checkout `.env` into `process.env`, so a feature
 * that read `process.env` alone saw nothing configured there. One reader keeps
 * the precedence in one place: the process environment, then `.env`, and for
 * keys declared as installation settings the revisioned store decides with that
 * value as its legacy input. A key a feature always read from the process
 * environment alone is read with `source: 'process'`, so moving the read here
 * does not change where its value comes from.
 */
import type { HostExtensionSettings, HostSettingReadOptions } from '../contracts/host-extension.js';
import { settingDefinition } from '../config-store/installation-settings.js';
import { readSetting } from '../config-store/settings-reader.js';
import { readEnvFile } from '../env.js';

export function readHostSetting(key: string, options: HostSettingReadOptions = {}): string | undefined {
  if (options.source === 'process') return process.env[key];
  const legacy = process.env[key] || readEnvFile([key])[key] || undefined;
  return settingDefinition(key) ? readSetting(key, legacy) || undefined : legacy;
}

export const hostExtensionSettings: HostExtensionSettings = Object.freeze({
  get: readHostSetting,
  processEnv: (): NodeJS.ProcessEnv => ({ ...process.env }),
});
