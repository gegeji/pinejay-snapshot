import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { performProtectedChannelUninstall, runChannelUninstall, type CommandRunner } from './uninstall-channel.js';
import { CHANNEL_INSTALL_MANIFEST, type ManifestFileUninstallChannel } from '../setup/channel-install-manifest.js';

const roots: string[] = [];

function recordedPnpmCommand(command: string, args: string[]): string {
  if (command === process.execPath && args[0] && /^pnpm(?:\.c?js)?$/.test(path.basename(args[0]))) {
    return `pnpm ${args.slice(1).join(' ')}`;
  }
  return `${command} ${args.join(' ')}`;
}

function writeInstalledPackage(root: string, channel: ManifestFileUninstallChannel): void {
  const config = CHANNEL_INSTALL_MANIFEST[channel];
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ dependencies: { [config.packageName]: config.packageVersion } }),
  );
  const packageRoot = path.join(root, 'node_modules', config.packageName);
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ version: config.packageVersion }));
}

function assertInstallerMatchesManifest(channel: keyof typeof CHANNEL_INSTALL_MANIFEST, installer: string): void {
  expect(installer).toContain('setup/lib/channel-install-entry.sh');
  expect(installer).toContain(`nanoclaw_run_channel_install ${channel} install`);
  expect(installer).not.toMatch(/git show|pnpm install|>\s*src\/|\.env\.tmp/);
}

function makeRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-uninstall-channel-')));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'data'));
  fs.mkdirSync(path.join(root, 'src', 'core', 'channels'), { recursive: true });
  fs.mkdirSync(path.join(root, 'setup'));
  fs.writeFileSync(path.join(root, 'src', 'core', 'channels', 'discord.ts'), 'export const discord = true;\n');
  fs.writeFileSync(
    path.join(root, 'src', 'core', 'channels', 'index.ts'),
    "import './discord.js';\nimport './web.js';\n",
  );
  fs.writeFileSync(path.join(root, '.env'), 'DISCORD_BOT_TOKEN=secret\nKEEP=value\n', { mode: 0o600 });
  writeInstalledPackage(root, 'discord');
  fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('protected channel uninstall', () => {
  it('backs up exact files before removing source, import, environment and package', () => {
    const root = makeRoot();
    const calls: string[] = [];
    const run: CommandRunner = (command, args) => calls.push(recordedPnpmCommand(command, args));

    const backup = performProtectedChannelUninstall(
      root,
      'discord',
      run,
      new Date('2026-08-08T01:02:03.000Z'),
      () => {},
    );

    expect(fs.existsSync(path.join(root, 'src', 'core', 'channels', 'discord.ts'))).toBe(false);
    expect(fs.readFileSync(path.join(root, 'src', 'core', 'channels', 'index.ts'), 'utf8')).toBe(
      "import './web.js';\n",
    );
    expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toBe('KEEP=value\n');
    expect(calls).toEqual([
      'pnpm install --lockfile-only --ignore-scripts',
      'pnpm install --frozen-lockfile',
      'pnpm run build',
    ]);
    expect(fs.statSync(backup).mode & 0o777).toBe(0o700);
    const manifest = JSON.parse(fs.readFileSync(path.join(backup, 'manifest.json'), 'utf8')) as {
      files: Array<{ path: string; sha256: string | null }>;
    };
    expect(manifest.files.find((entry) => entry.path === 'src/core/channels/discord.ts')?.sha256).toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect(fs.readFileSync(path.join(backup, 'files', 'src', 'core', 'channels', 'discord.ts'), 'utf8')).toContain(
      'discord',
    );
  });

  it('rejects invalid channel arguments before attempting stop', () => {
    const root = makeRoot();
    expect(() => runChannelUninstall(['--project-root', root, '--channel', 'discrod'])).toThrow(
      /Unsupported channel uninstall/,
    );
    expect(() => runChannelUninstall(['--project-root', root, '--channel', 'discord', '--force', 'true'])).toThrow(
      /Unsupported channel-uninstall argument/,
    );
    expect(fs.existsSync(path.join(root, 'stop.sh'))).toBe(false);
  });

  it('restores every checkout file and package state when build fails', () => {
    const root = makeRoot();
    const originals = new Map(
      ['src/core/channels/discord.ts', 'src/core/channels/index.ts', '.env', 'package.json', 'pnpm-lock.yaml'].map(
        (file) => [file, fs.readFileSync(path.join(root, file))],
      ),
    );
    let firstBuild = true;
    const calls: string[] = [];
    const run: CommandRunner = (command, args) => {
      const recorded = recordedPnpmCommand(command, args);
      calls.push(recorded);
      if (recorded === 'pnpm run build' && firstBuild) {
        firstBuild = false;
        throw new Error('synthetic build failure');
      }
    };

    expect(() => performProtectedChannelUninstall(root, 'discord', run, new Date(), () => {})).toThrow(
      /failed and was rolled back/,
    );
    for (const [file, contents] of originals) {
      expect(fs.readFileSync(path.join(root, file))).toEqual(contents);
    }
    expect(calls).toEqual([
      'pnpm install --lockfile-only --ignore-scripts',
      'pnpm install --frozen-lockfile',
      'pnpm run build',
      'pnpm install --frozen-lockfile',
      'pnpm run build',
    ]);
  });

  it('rejects a symbolic-link source before changing any live file', () => {
    const root = makeRoot();
    const outside = path.join(root, 'outside.ts');
    fs.writeFileSync(outside, 'outside\n');
    fs.unlinkSync(path.join(root, 'src', 'core', 'channels', 'discord.ts'));
    fs.symlinkSync(outside, path.join(root, 'src', 'core', 'channels', 'discord.ts'));

    expect(() =>
      performProtectedChannelUninstall(
        root,
        'discord',
        () => {},
        new Date(),
        () => {},
      ),
    ).toThrow(/not an ordinary file/);
    expect(fs.readFileSync(outside, 'utf8')).toBe('outside\n');
    expect(fs.readFileSync(path.join(root, 'src', 'core', 'channels', 'index.ts'), 'utf8')).toContain('discord');
  });

  it('rejects a declared dependency version that differs from the manifest before any write', () => {
    const root = makeRoot();
    const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    packageJson.dependencies[CHANNEL_INSTALL_MANIFEST.discord.packageName] = '0.0.0-wrong';
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(packageJson));
    const calls: string[] = [];

    expect(() =>
      performProtectedChannelUninstall(
        root,
        'discord',
        (command, args) => calls.push(recordedPnpmCommand(command, args)),
        new Date(),
        () => {},
      ),
    ).toThrow(/partially installed|drifted/);

    expect(calls).toEqual([]);
    expect(fs.existsSync(path.join(root, 'src/core/channels/discord.ts'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'data/maintenance-backups'))).toBe(false);
  });

  it('rejects a missing installed package before any write', () => {
    const root = makeRoot();
    fs.rmSync(path.join(root, 'node_modules', CHANNEL_INSTALL_MANIFEST.discord.packageName), {
      recursive: true,
      force: true,
    });
    const calls: string[] = [];

    expect(() =>
      performProtectedChannelUninstall(
        root,
        'discord',
        (command, args) => calls.push(recordedPnpmCommand(command, args)),
        new Date(),
        () => {},
      ),
    ).toThrow(/partially installed|drifted/);

    expect(calls).toEqual([]);
    expect(fs.existsSync(path.join(root, 'src/core/channels/discord.ts'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'data/maintenance-backups'))).toBe(false);
  });

  it('removes indented environment assignments accepted by the runtime parser', () => {
    const root = makeRoot();
    fs.writeFileSync(
      path.join(root, '.env'),
      '  DISCORD_BOT_TOKEN = secret\n\tDISCORD_PUBLIC_KEY=public-key\nKEEP=value\n',
    );

    performProtectedChannelUninstall(
      root,
      'discord',
      () => {},
      new Date(),
      () => {},
    );

    expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toBe('KEEP=value\n');
  });

  it('mechanically proves every shell installer matches the shared manifest', () => {
    for (const channel of Object.keys(CHANNEL_INSTALL_MANIFEST) as Array<keyof typeof CHANNEL_INSTALL_MANIFEST>) {
      const installer = fs.readFileSync(path.join(process.cwd(), 'setup', `install-${channel}.sh`), 'utf8');
      assertInstallerMatchesManifest(channel, installer);
    }
  });

  it('covers environment keys written by the shipped installers', () => {
    for (const channel of Object.keys(CHANNEL_INSTALL_MANIFEST) as Array<keyof typeof CHANNEL_INSTALL_MANIFEST>) {
      const entry = CHANNEL_INSTALL_MANIFEST[channel];
      const prefixes = new Set(entry.envKeys.map((key) => key.split('_')[0]));
      const observed = new Set<string>();
      for (const key of Object.keys(('installEnv' in entry && entry.installEnv) || {})) observed.add(key);
      const credentialWriter = path.join(process.cwd(), 'setup', `add-${channel}.sh`);
      if (fs.existsSync(credentialWriter)) {
        const source = fs.readFileSync(credentialWriter, 'utf8');
        for (const match of source.matchAll(/^\s*upsert_env\s+([A-Z][A-Z0-9_]+)/gm)) {
          if (prefixes.has(match[1].split('_')[0])) observed.add(match[1]);
        }
      }
      for (const key of observed) expect(entry.envKeys, channel).toContain(key);
    }
  });

  it('detects an installer that writes an undeclared remote source file', () => {
    const installer = fs.readFileSync(path.join(process.cwd(), 'setup/install-discord.sh'), 'utf8');
    const changed = installer.replace(
      'nanoclaw_run_channel_install discord install "$@"',
      'git show origin/channels:src/core/channels/undeclared.ts > src/core/channels/undeclared.ts\n' +
        'nanoclaw_run_channel_install discord install "$@"',
    );
    expect(() => assertInstallerMatchesManifest('discord', changed)).toThrow();
  });

  it('removes every Telegram-owned source and registration while preserving trunk lifecycle code', () => {
    const root = makeRoot();
    fs.rmSync(path.join(root, 'src', 'core', 'channels', 'discord.ts'));
    const manifest = CHANNEL_INSTALL_MANIFEST.telegram;
    for (const sourceFile of manifest.sourceFiles) {
      fs.mkdirSync(path.dirname(path.join(root, sourceFile)), { recursive: true });
      fs.writeFileSync(path.join(root, sourceFile), `// ${sourceFile}\n`);
    }
    const pairingPath = path.join(root, 'setup/pair-telegram.ts');
    fs.writeFileSync(pairingPath, 'export const trunkOwnedPairing = true;\n');
    fs.writeFileSync(path.join(root, 'src/core/channels/index.ts'), "import './telegram.js';\nimport './web.js';\n");
    fs.writeFileSync(
      path.join(root, 'setup/index.ts'),
      "const STEPS = {\n  'pair-telegram': () => import('./pair-telegram.js'),\n};\n",
    );
    fs.writeFileSync(path.join(root, '.env'), 'TELEGRAM_BOT_TOKEN=secret\nKEEP=value\n');
    writeInstalledPackage(root, 'telegram');

    performProtectedChannelUninstall(
      root,
      'telegram',
      () => {},
      new Date(),
      () => {},
    );

    for (const sourceFile of manifest.sourceFiles) expect(fs.existsSync(path.join(root, sourceFile))).toBe(false);
    expect(fs.readFileSync(pairingPath, 'utf8')).toBe('export const trunkOwnedPairing = true;\n');
    expect(fs.readFileSync(path.join(root, 'src/core/channels/index.ts'), 'utf8')).not.toContain('telegram.js');
    expect(fs.readFileSync(path.join(root, 'setup/index.ts'), 'utf8')).not.toContain('pair-telegram');
  });

  it('uses the host bridge plain-message path instead of reinstalling the retired Linear catchAll patch', () => {
    const bridge = fs.readFileSync(path.join(process.cwd(), 'src/core/channels/chat-sdk-bridge.ts'), 'utf8');
    expect(CHANNEL_INSTALL_MANIFEST.linear.registrations).toHaveLength(1);
    expect(CHANNEL_INSTALL_MANIFEST.linear.registrations[0]?.file).toBe('src/core/channels/index.ts');
    expect(bridge).toContain('chat.onNewMessage(UNSUBSCRIBED_MESSAGE_PATTERN');
    expect(bridge).toContain('export const UNSUBSCRIBED_MESSAGE_PATTERN = /.*/;');
    expect(bridge).not.toContain('catchAll?: boolean;');
  });

  it('removes the Linear source and import without touching the shared bridge', () => {
    const root = makeRoot();
    fs.rmSync(path.join(root, 'src', 'core', 'channels', 'discord.ts'));
    const manifest = CHANNEL_INSTALL_MANIFEST.linear;
    fs.writeFileSync(path.join(root, 'src/core/channels/linear.ts'), 'export const linear = true;\n');
    fs.writeFileSync(path.join(root, 'src/core/channels/index.ts'), "import './linear.js';\nimport './web.js';\n");
    fs.writeFileSync(path.join(root, 'src/core/channels/chat-sdk-bridge.ts'), 'shared bridge\n');
    fs.writeFileSync(path.join(root, '.env'), 'LINEAR_API_KEY=secret\nKEEP=value\n');
    writeInstalledPackage(root, 'linear');

    performProtectedChannelUninstall(
      root,
      'linear',
      () => {},
      new Date(),
      () => {},
    );

    expect(fs.readFileSync(path.join(root, 'src/core/channels/chat-sdk-bridge.ts'), 'utf8')).toBe('shared bridge\n');
    expect(fs.existsSync(path.join(root, 'src/core/channels/linear.ts'))).toBe(false);
  });

  it('rejects a Linear install with a missing declared package before backup or source deletion', () => {
    const root = makeRoot();
    fs.rmSync(path.join(root, 'src', 'core', 'channels', 'discord.ts'));
    const manifest = CHANNEL_INSTALL_MANIFEST.linear;
    fs.writeFileSync(path.join(root, 'src/core/channels/linear.ts'), 'export const linear = true;\n');
    fs.writeFileSync(path.join(root, 'src/core/channels/index.ts'), "import './linear.js';\n");
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ dependencies: {} }));
    const calls: string[] = [];

    expect(() =>
      performProtectedChannelUninstall(
        root,
        'linear',
        (command, args) => calls.push(recordedPnpmCommand(command, args)),
        new Date(),
        () => {},
      ),
    ).toThrow(/partially installed|drifted/);

    expect(fs.readFileSync(path.join(root, 'src/core/channels/linear.ts'), 'utf8')).toContain('linear');
    expect(calls).toEqual([]);
    expect(fs.existsSync(path.join(root, 'data/maintenance-backups'))).toBe(false);
  });

  it('rejects a Telegram uninstall missing one owned source before any write', () => {
    const root = makeRoot();
    fs.rmSync(path.join(root, 'src', 'core', 'channels', 'discord.ts'));
    const manifest = CHANNEL_INSTALL_MANIFEST.telegram;
    for (const sourceFile of manifest.sourceFiles.slice(0, -1)) {
      fs.mkdirSync(path.dirname(path.join(root, sourceFile)), { recursive: true });
      fs.writeFileSync(path.join(root, sourceFile), `// ${sourceFile}\n`);
    }
    fs.mkdirSync(path.join(root, 'setup'), { recursive: true });
    fs.writeFileSync(path.join(root, 'setup/pair-telegram.ts'), 'export const trunkOwnedPairing = true;\n');
    fs.writeFileSync(path.join(root, 'src/core/channels/index.ts'), "import './telegram.js';\n");
    fs.writeFileSync(path.join(root, 'setup/index.ts'), "  'pair-telegram': () => import('./pair-telegram.js'),\n");
    writeInstalledPackage(root, 'telegram');

    expect(() =>
      performProtectedChannelUninstall(
        root,
        'telegram',
        () => {},
        new Date(),
        () => {},
      ),
    ).toThrow(/partially installed|drifted/);
    expect(fs.existsSync(path.join(root, manifest.sourceFiles[0]))).toBe(true);
    expect(fs.existsSync(path.join(root, 'data/maintenance-backups'))).toBe(false);
  });

  it('rejects Telegram uninstall before backup when trunk lifecycle code is missing', () => {
    const root = makeRoot();
    fs.rmSync(path.join(root, 'src', 'core', 'channels', 'discord.ts'));
    const manifest = CHANNEL_INSTALL_MANIFEST.telegram;
    for (const sourceFile of manifest.sourceFiles) {
      fs.mkdirSync(path.dirname(path.join(root, sourceFile)), { recursive: true });
      fs.writeFileSync(path.join(root, sourceFile), `// ${sourceFile}\n`);
    }
    fs.writeFileSync(path.join(root, 'src/core/channels/index.ts'), "import './telegram.js';\n");
    fs.writeFileSync(path.join(root, 'setup/index.ts'), "  'pair-telegram': () => import('./pair-telegram.js'),\n");
    writeInstalledPackage(root, 'telegram');

    expect(() =>
      performProtectedChannelUninstall(
        root,
        'telegram',
        () => {},
        new Date(),
        () => {},
      ),
    ).toThrow(/Required trunk-owned channel file is missing: setup\/pair-telegram\.ts/);
    for (const sourceFile of manifest.sourceFiles) expect(fs.existsSync(path.join(root, sourceFile))).toBe(true);
    expect(fs.existsSync(path.join(root, 'data/maintenance-backups'))).toBe(false);
  });
});
