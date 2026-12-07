export type SettingCategory =
  'tts' | 'provider-model' | 'provider-endpoint' | 'feeds' | 'widget' | 'word-daily' | 'channel' | 'nmem' | 'access';

export type ActivationPolicy = 'next-read' | 'next-spawn' | 'host-restart';

export interface SettingDefinition {
  key: string;
  category: SettingCategory;
  activation: ActivationPolicy;
  purpose: string;
  machineBound?: true;
}

export const SETTING_DEFINITIONS: readonly SettingDefinition[] = Object.freeze([
  {
    key: 'NANOCLAW_DASHBOARD_PUBLIC_ORIGIN',
    category: 'access',
    activation: 'host-restart',
    purpose: 'the https origin the public panel listener answers for',
  },
  {
    key: 'NANOCLAW_DASHBOARD_PUBLIC_PORT',
    category: 'access',
    activation: 'host-restart',
    purpose: 'the loopback port the public panel listener binds, which the tunnel targets',
  },
  {
    key: 'NANOCLAW_TTS_CACHE_DIR',
    category: 'tts',
    activation: 'next-read',
    purpose: 'where synthesized audio is cached',
  },

  {
    key: 'ANTHROPIC_MODEL',
    category: 'provider-model',
    activation: 'next-spawn',
    purpose: 'default Anthropic-family model id',
  },
  { key: 'CODEX_MODEL', category: 'provider-model', activation: 'next-spawn', purpose: 'default Codex model id' },

  {
    key: 'NANOCLAW_X_USER_DATA_DIR',
    category: 'feeds',
    activation: 'next-read',
    purpose: 'browser profile directory for the X fetcher',
    machineBound: true,
  },

  {
    key: 'NANOCLAW_CHROMIUM_PATH',
    category: 'widget',
    activation: 'host-restart',
    purpose: 'the Chromium binary the Host headless renderer launches',
    machineBound: true,
  },
  {
    key: 'WIDGET_HOSTNAME',
    category: 'widget',
    activation: 'host-restart',
    purpose: 'hostname widgets are served under',
  },

  {
    key: 'WORD_DAILY_AI_MAX',
    category: 'word-daily',
    activation: 'next-read',
    purpose: 'per-window cap on AI-generated word entries',
  },
  {
    key: 'WORD_DAILY_DELIVER_VIA',
    category: 'word-daily',
    activation: 'next-read',
    purpose: 'delivery channel for the daily word',
  },

  {
    key: 'WECHAT_ENABLED',
    category: 'channel',
    activation: 'host-restart',
    purpose: 'whether the WeChat adapter starts',
  },

  { key: 'NMEM_API_URL', category: 'nmem', activation: 'next-spawn', purpose: 'nmem server endpoint' },
  {
    key: 'ONECLI_URL',
    category: 'nmem',
    activation: 'next-read',
    purpose:
      'legacy one-cli endpoint; the inventory finds no reader, so this is a retirement candidate, not a live setting',
  },
]);

export type InstallationSettings = Record<string, string>;

export function settingKeys(): string[] {
  return SETTING_DEFINITIONS.map((definition) => definition.key);
}

export function settingsInCategory(category: SettingCategory): SettingDefinition[] {
  return SETTING_DEFINITIONS.filter((definition) => definition.category === category);
}

export function machineBoundSettings(): SettingDefinition[] {
  return SETTING_DEFINITIONS.filter((definition) => definition.machineBound);
}

export function settingDefinition(key: string): SettingDefinition | undefined {
  return SETTING_DEFINITIONS.find((definition) => definition.key === key);
}

export function normalizeSettings(raw: Record<string, string | undefined>): InstallationSettings {
  const out: InstallationSettings = {};
  for (const definition of SETTING_DEFINITIONS) {
    const value = raw[definition.key];
    if (value !== undefined) out[definition.key] = value;
  }
  return out;
}

export const CUTOVER_WIRED_CATEGORIES: readonly SettingCategory[] = Object.freeze([
  'tts',
  'feeds',
  'word-daily',
  'widget',
  'channel',
  'nmem',
  'provider-model',
  'access',
]);

export function isCategoryWired(category: SettingCategory): boolean {
  return CUTOVER_WIRED_CATEGORIES.includes(category);
}
