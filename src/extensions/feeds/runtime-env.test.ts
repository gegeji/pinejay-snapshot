import { afterEach, describe, expect, it } from 'vitest';

import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import {
  _testOnly_clearSuppliedXBrowserSettings,
  xBrowserEnv,
  xBrowserSetting,
  xBrowserSettings,
} from '../x-browser/runtime-env.js';
import { FEED_RUNTIME_ENV_KEYS, loadFeedRuntimeEnv } from './runtime-env.js';

function fakeSettings(processEnv: NodeJS.ProcessEnv, envFile: Record<string, string>): HostExtensionSettings {
  return {
    get: (key, options) =>
      options?.source === 'process' ? processEnv[key] : processEnv[key] || envFile[key] || undefined,
    processEnv: () => ({ ...processEnv }),
  };
}

afterEach(() => _testOnly_clearSuppliedXBrowserSettings());

describe('loadFeedRuntimeEnv', () => {
  it('supplies allow-listed keys from .env to the X browser readers when the process env lacks them', () => {
    const processEnv: NodeJS.ProcessEnv = {};
    const settings = fakeSettings(processEnv, {
      NANOCLAW_X_USER_DATA_DIR: '/tmp/x-profile',
      NANOCLAW_X_HEADLESS: 'false',
      ANTHROPIC_API_KEY: 'sk-secret',
    });
    xBrowserSettings.set(settings);
    const applied = loadFeedRuntimeEnv(settings);

    expect(applied).toEqual(['NANOCLAW_X_USER_DATA_DIR', 'NANOCLAW_X_HEADLESS']);
    expect(xBrowserSetting('NANOCLAW_X_USER_DATA_DIR')).toBe('/tmp/x-profile');
    expect(xBrowserSetting('NANOCLAW_X_HEADLESS')).toBe('false');
    expect(xBrowserSetting('ANTHROPIC_API_KEY')).toBeUndefined();
    expect(xBrowserEnv()).toMatchObject({ NANOCLAW_X_USER_DATA_DIR: '/tmp/x-profile', NANOCLAW_X_HEADLESS: 'false' });
    expect(xBrowserEnv().ANTHROPIC_API_KEY).toBeUndefined();
    expect(processEnv).toEqual({});
  });

  it('does not overwrite shell-exported vars (shell wins)', () => {
    const settings = fakeSettings(
      { NANOCLAW_X_USER_DATA_DIR: '/from/shell' },
      { NANOCLAW_X_USER_DATA_DIR: '/from/dotenv' },
    );
    xBrowserSettings.set(settings);
    const applied = loadFeedRuntimeEnv(settings);

    expect(applied).toEqual([]);
    expect(xBrowserSetting('NANOCLAW_X_USER_DATA_DIR')).toBe('/from/shell');
    expect(xBrowserEnv().NANOCLAW_X_USER_DATA_DIR).toBe('/from/shell');
  });

  it('fills a key the process env holds empty', () => {
    const settings = fakeSettings({ NANOCLAW_X_MAX_SCROLLS: '' }, { NANOCLAW_X_MAX_SCROLLS: '3' });
    xBrowserSettings.set(settings);

    expect(loadFeedRuntimeEnv(settings)).toEqual(['NANOCLAW_X_MAX_SCROLLS']);
    expect(xBrowserSetting('NANOCLAW_X_MAX_SCROLLS')).toBe('3');
    expect(xBrowserEnv().NANOCLAW_X_MAX_SCROLLS).toBe('3');
  });

  it('returns empty list when nothing matches', () => {
    const settings = fakeSettings({}, {});
    xBrowserSettings.set(settings);
    expect(loadFeedRuntimeEnv(settings)).toEqual([]);
    expect(xBrowserSetting('NANOCLAW_X_USER_DATA_DIR')).toBeUndefined();
  });

  it('allow-list keys are all X-prefixed non-secret runtime config', () => {
    for (const key of FEED_RUNTIME_ENV_KEYS) {
      expect(key.startsWith('NANOCLAW_X_')).toBe(true);
    }
  });
});
