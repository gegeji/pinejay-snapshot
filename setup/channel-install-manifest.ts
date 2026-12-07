export interface ChannelRegistrationEdit {
  file: string;
  exactText: string;
  installerEvidence: string;
  insert: { placement: 'append' } | { placement: 'after'; anchor: string };
}

export interface ChannelInstallManifestEntry {
  sourceFiles: readonly string[];
  requiredLocalFiles?: readonly string[];
  envKeys: readonly string[];
  packageName?: string;
  packageVersion?: string;
  registrations: readonly ChannelRegistrationEdit[];
  installEnv?: Readonly<Record<string, string>>;
  postInstall?: 'matrix-esm-extension-patch';
}

const channelImport = (channel: string): ChannelRegistrationEdit => ({
  file: 'src/core/channels/index.ts',
  exactText: `import './${channel}.js';\n`,
  installerEvidence: `import './${channel}.js';`,
  insert: { placement: 'append' },
});

export const CHANNEL_INSTALL_MANIFEST = {
  discord: {
    sourceFiles: ['src/core/channels/discord.ts'],
    envKeys: ['DISCORD_BOT_TOKEN', 'DISCORD_APPLICATION_ID', 'DISCORD_PUBLIC_KEY'],
    packageName: '@chat-adapter/discord',
    packageVersion: '4.45.0',
    registrations: [channelImport('discord')],
  },
  gchat: {
    sourceFiles: ['src/core/channels/gchat.ts'],
    envKeys: ['GCHAT_CREDENTIALS'],
    packageName: '@chat-adapter/gchat',
    packageVersion: '4.45.0',
    registrations: [channelImport('gchat')],
  },
  github: {
    sourceFiles: ['src/core/channels/github.ts'],
    envKeys: ['GITHUB_TOKEN', 'GITHUB_WEBHOOK_SECRET', 'GITHUB_BOT_USERNAME'],
    packageName: '@chat-adapter/github',
    packageVersion: '4.45.0',
    registrations: [channelImport('github')],
  },
  imessage: {
    sourceFiles: ['src/core/channels/imessage.ts'],
    envKeys: ['IMESSAGE_ENABLED', 'IMESSAGE_LOCAL', 'IMESSAGE_SERVER_URL', 'IMESSAGE_API_KEY'],
    packageName: 'chat-adapter-imessage',
    packageVersion: '0.1.1',
    registrations: [channelImport('imessage')],
  },
  linear: {
    sourceFiles: ['src/core/channels/linear.ts'],
    envKeys: [
      'LINEAR_CLIENT_ID',
      'LINEAR_CLIENT_SECRET',
      'LINEAR_API_KEY',
      'LINEAR_WEBHOOK_SECRET',
      'LINEAR_BOT_USERNAME',
      'LINEAR_TEAM_KEY',
    ],
    packageName: '@chat-adapter/linear',
    packageVersion: '4.45.0',
    registrations: [channelImport('linear')],
  },
  matrix: {
    sourceFiles: ['src/core/channels/matrix.ts'],
    envKeys: [
      'MATRIX_BASE_URL',
      'MATRIX_USERNAME',
      'MATRIX_PASSWORD',
      'MATRIX_ACCESS_TOKEN',
      'MATRIX_USER_ID',
      'MATRIX_BOT_USERNAME',
      'MATRIX_INVITE_AUTOJOIN',
      'MATRIX_INVITE_AUTOJOIN_ALLOWLIST',
      'MATRIX_RECOVERY_KEY',
      'MATRIX_DEVICE_ID',
    ],
    packageName: '@beeper/chat-adapter-matrix',
    packageVersion: '0.2.0',
    registrations: [channelImport('matrix')],
    postInstall: 'matrix-esm-extension-patch',
  },
  resend: {
    sourceFiles: ['src/core/channels/resend.ts'],
    envKeys: ['RESEND_API_KEY', 'RESEND_FROM_ADDRESS', 'RESEND_FROM_NAME', 'RESEND_WEBHOOK_SECRET'],
    packageName: '@resend/chat-sdk-adapter',
    packageVersion: '0.1.1',
    registrations: [channelImport('resend')],
  },
  teams: {
    sourceFiles: ['src/core/channels/teams.ts'],
    envKeys: ['TEAMS_APP_ID', 'TEAMS_APP_PASSWORD', 'TEAMS_APP_TYPE', 'TEAMS_APP_TENANT_ID'],
    packageName: '@chat-adapter/teams',
    packageVersion: '4.45.0',
    registrations: [channelImport('teams')],
  },
  telegram: {
    sourceFiles: [
      'src/core/channels/telegram.ts',
      'src/shared/channels/telegram-pairing.ts',
      'src/shared/channels/telegram-pairing.test.ts',
      'src/shared/channels/telegram-markdown-sanitize.ts',
      'src/shared/channels/telegram-markdown-sanitize.test.ts',
    ],
    requiredLocalFiles: ['setup/pair-telegram.ts'],
    envKeys: ['TELEGRAM_BOT_TOKEN'],
    packageName: '@chat-adapter/telegram',
    packageVersion: '4.45.0',
    registrations: [
      channelImport('telegram'),
      {
        file: 'setup/index.ts',
        exactText: "  'pair-telegram': () => import('./pair-telegram.js'),\n",
        installerEvidence: "'pair-telegram':",
        insert: { placement: 'after', anchor: "  register: () => import('./register.js'),\n" },
      },
    ],
  },
  webex: {
    sourceFiles: ['src/core/channels/webex.ts'],
    envKeys: ['WEBEX_BOT_TOKEN', 'WEBEX_WEBHOOK_SECRET'],
    packageName: '@bitbasti/chat-adapter-webex',
    packageVersion: '0.1.0',
    registrations: [channelImport('webex')],
  },
  'whatsapp-cloud': {
    sourceFiles: ['src/core/channels/whatsapp-cloud.ts'],
    envKeys: ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN'],
    packageName: '@chat-adapter/whatsapp',
    packageVersion: '4.45.0',
    registrations: [channelImport('whatsapp-cloud')],
  },
  wechat: {
    sourceFiles: ['src/shared/channels/wechat.ts'],
    requiredLocalFiles: [
      'src/shared/channels/wechat/protocol.ts',
      'src/shared/channels/wechat/cdn.ts',
      'src/shared/channels/wechat/inbound.ts',
      'src/shared/channels/wechat/client.ts',
      'src/shared/channels/wechat/login.ts',
    ],
    envKeys: ['WECHAT_ENABLED'],
    registrations: [channelImport('wechat')],
    installEnv: { WECHAT_ENABLED: 'true' },
  },
} as const satisfies Record<string, ChannelInstallManifestEntry>;

export type ManifestChannel = keyof typeof CHANNEL_INSTALL_MANIFEST;
export type ManifestFileUninstallChannel = Exclude<ManifestChannel, 'wechat'>;
