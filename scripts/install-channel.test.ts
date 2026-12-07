import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  CHANNEL_INSTALL_MANIFEST,
  type ChannelInstallManifestEntry,
  type ManifestChannel,
} from '../setup/channel-install-manifest.js';
import { HOST_MAINTENANCE_CHANNELS } from '../src/shared/host-runtime/maintenance-command.js';
import {
  classifyChannelInstall,
  performProtectedChannelInstall,
  type ChannelInstallExecutor,
} from './install-channel.js';

const roots: string[] = [];

function pnpmArgs(command: string, args: string[]): string[] | null {
  if (command === 'pnpm') return args;
  if (command === process.execPath && args[0] && /^pnpm(?:\.c?js)?$/.test(path.basename(args[0]))) {
    return args.slice(1);
  }
  return null;
}

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-channel-install-test-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'data'));
  fs.mkdirSync(path.join(root, 'src', 'core', 'channels'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src', 'shared', 'channels'), { recursive: true });
  fs.mkdirSync(path.join(root, 'setup'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/core/channels/index.ts'), "import './web.js';\n");
  fs.writeFileSync(path.join(root, 'setup/index.ts'), "  register: () => import('./register.js'),\n");
  fs.writeFileSync(path.join(root, 'setup/pair-telegram.ts'), 'export const trunkOwnedPairing = true;\n');
  for (const config of Object.values(CHANNEL_INSTALL_MANIFEST) as ChannelInstallManifestEntry[]) {
    for (const file of config.requiredLocalFiles ?? []) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), 'export {};\n');
    }
  }
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"fixture","dependencies":{}}\n');
  fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  return fs.realpathSync(root);
}

function reconcileNodeModule(root: string, channel: ManifestChannel, matrixAlreadyPatched = false): void {
  const config: ChannelInstallManifestEntry = CHANNEL_INSTALL_MANIFEST[channel];
  if (!config.packageName) return;
  const parsed = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  const packageRoot = path.join(root, 'node_modules', config.packageName);
  const version = parsed.dependencies?.[config.packageName];
  fs.rmSync(packageRoot, { recursive: true, force: true });
  if (version) {
    fs.mkdirSync(packageRoot, { recursive: true });
    fs.writeFileSync(path.join(packageRoot, 'package.json'), `${JSON.stringify({ version })}\n`);
    if (channel === 'matrix') {
      fs.mkdirSync(path.join(packageRoot, 'dist'), { recursive: true });
      fs.writeFileSync(
        path.join(packageRoot, 'dist/index.js'),
        matrixAlreadyPatched
          ? 'import value from "matrix-js-sdk/lib/value.js";\n'
          : 'import value from "matrix-js-sdk/lib/value";\n',
      );
    }
  }
}

function executor(
  root: string,
  channel: ManifestChannel,
  failure?: 'fetch' | 'remote' | 'plan' | 'install' | 'post-install' | 'version' | 'build',
): ChannelInstallExecutor {
  let liveInstall = 0;
  let build = 0;
  return {
    output(_command, _args, _cwd) {
      if (_args[0] === 'rev-parse') return Buffer.from(`${'a'.repeat(40)}\n`);
      if (failure === 'remote') throw new Error('synthetic remote failure');
      return Buffer.from(`export const adapter = ${JSON.stringify(channel)};\n`);
    },
    run(command, args, cwd) {
      if (command === 'git') {
        if (failure === 'fetch') throw new Error('synthetic fetch failure');
        return;
      }
      if (cwd !== root) {
        if (failure === 'plan') throw new Error('synthetic plan failure');
        fs.writeFileSync(path.join(cwd, 'pnpm-lock.yaml'), `planned: ${channel}\n`);
        return;
      }
      const trustedArgs = pnpmArgs(command, args);
      if (trustedArgs?.join(' ') === 'install --frozen-lockfile') {
        liveInstall += 1;
        reconcileNodeModule(root, channel, failure === 'post-install');
        if (failure === 'version') {
          const packageJson = path.join(
            root,
            'node_modules',
            (CHANNEL_INSTALL_MANIFEST[channel] as ChannelInstallManifestEntry).packageName ?? '',
            'package.json',
          );
          if (fs.existsSync(packageJson)) fs.writeFileSync(packageJson, '{"version":"0.0.0-wrong"}\n');
        }
        if (failure === 'install' && liveInstall === 1) throw new Error('synthetic install failure');
        return;
      }
      if (trustedArgs?.join(' ') === 'run build') {
        build += 1;
        if (failure === 'build' && build === 1) throw new Error('synthetic build failure');
      }
    },
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('manifest-driven protected channel install', () => {
  it('keeps the closed maintenance operation channel set identical to the install manifest', () => {
    expect([...HOST_MAINTENANCE_CHANNELS].sort()).toEqual(Object.keys(CHANNEL_INSTALL_MANIFEST).sort());
  });

  it('pins every Chat SDK adapter to the repository Chat SDK baseline', () => {
    const packageJson = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    const chatVersion = packageJson.dependencies.chat.replace(/^[~^]/, '');
    for (const [channel, config] of Object.entries(CHANNEL_INSTALL_MANIFEST) as [
      string,
      ChannelInstallManifestEntry,
    ][]) {
      if (!config.packageName?.startsWith('@chat-adapter/')) continue;
      expect(config.packageVersion, channel).toBe(chatVersion);
    }
  });

  it.each(Object.keys(CHANNEL_INSTALL_MANIFEST) as ManifestChannel[])(
    '%s installs every manifest-owned surface',
    (channel) => {
      const root = makeRoot();
      expect(performProtectedChannelInstall(root, channel, false, executor(root, channel), new Date(), () => {})).toBe(
        'installed',
      );
      expect(classifyChannelInstall(root, channel)).toBe('installed');
      const config: ChannelInstallManifestEntry = CHANNEL_INSTALL_MANIFEST[channel];
      for (const sourceFile of config.sourceFiles) expect(fs.existsSync(path.join(root, sourceFile))).toBe(true);
      for (const registration of config.registrations) {
        expect(fs.readFileSync(path.join(root, registration.file), 'utf8')).toContain(registration.exactText);
      }
      const dependencies = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).dependencies;
      if (config.packageName) expect(dependencies[config.packageName]).toBe(config.packageVersion);
      else expect(dependencies).toEqual({});
      if (channel === 'wechat') expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toBe('WECHAT_ENABLED=true\n');
    },
  );

  it.each(['fetch', 'remote', 'plan'] as const)(
    'fails before the first live write when %s planning fails',
    (failure) => {
      const root = makeRoot();
      const originals = new Map(
        ['src/core/channels/index.ts', 'package.json', 'pnpm-lock.yaml'].map((file) => [
          file,
          fs.readFileSync(path.join(root, file)),
        ]),
      );
      expect(() =>
        performProtectedChannelInstall(
          root,
          'discord',
          false,
          executor(root, 'discord', failure),
          new Date(),
          () => {},
        ),
      ).toThrow(/synthetic/);
      for (const [file, contents] of originals) expect(fs.readFileSync(path.join(root, file))).toEqual(contents);
      expect(fs.existsSync(path.join(root, 'src/core/channels/discord.ts'))).toBe(false);
      expect(fs.existsSync(path.join(root, 'data/maintenance-backups'))).toBe(false);
    },
  );

  it.each(['install', 'build'] as const)(
    'restores source, registration, package, lock and node_modules when %s fails',
    (failure) => {
      const root = makeRoot();
      const originals = new Map(
        ['src/core/channels/index.ts', 'package.json', 'pnpm-lock.yaml'].map((file) => [
          file,
          fs.readFileSync(path.join(root, file)),
        ]),
      );
      expect(() =>
        performProtectedChannelInstall(
          root,
          'discord',
          false,
          executor(root, 'discord', failure),
          new Date(),
          () => {},
        ),
      ).toThrow(/rolled back/);
      for (const [file, contents] of originals) expect(fs.readFileSync(path.join(root, file))).toEqual(contents);
      expect(fs.existsSync(path.join(root, 'src/core/channels/discord.ts'))).toBe(false);
      expect(fs.existsSync(path.join(root, 'node_modules/@chat-adapter/discord'))).toBe(false);
    },
  );

  it.each([
    ['matrix', 'post-install'],
    ['discord', 'version'],
  ] as const)('rolls back %s when %s verification fails', (channel, failure) => {
    const root = makeRoot();
    const originals = new Map(
      ['src/core/channels/index.ts', 'package.json', 'pnpm-lock.yaml'].map((file) => [
        file,
        fs.readFileSync(path.join(root, file)),
      ]),
    );

    expect(() =>
      performProtectedChannelInstall(root, channel, false, executor(root, channel, failure), new Date(), () => {}),
    ).toThrow(/rolled back/);

    for (const [file, contents] of originals) expect(fs.readFileSync(path.join(root, file))).toEqual(contents);
    expect(fs.existsSync(path.join(root, CHANNEL_INSTALL_MANIFEST[channel].sourceFiles[0]!))).toBe(false);
    expect(fs.existsSync(path.join(root, 'node_modules', CHANNEL_INSTALL_MANIFEST[channel].packageName))).toBe(false);
  });

  it('restores the exact Matrix package file before dependency rollback after a build failure', () => {
    const root = makeRoot();
    const injected = executor(root, 'matrix', 'build');
    let liveInstalls = 0;
    let restoredBeforeDependencyRollback = false;
    const matrixTarget = path.join(root, 'node_modules/@beeper/chat-adapter-matrix/dist/index.js');

    expect(() =>
      performProtectedChannelInstall(
        root,
        'matrix',
        false,
        {
          output: (...args) => injected.output(...args),
          run(command, args, cwd) {
            if (cwd === root && pnpmArgs(command, args)?.join(' ') === 'install --frozen-lockfile') {
              liveInstalls += 1;
              if (liveInstalls === 2) {
                expect(fs.readFileSync(matrixTarget, 'utf8')).toContain('matrix-js-sdk/lib/value"');
                expect(fs.readFileSync(matrixTarget, 'utf8')).not.toContain('matrix-js-sdk/lib/value.js');
                restoredBeforeDependencyRollback = true;
              }
            }
            injected.run(command, args, cwd);
          },
        },
        new Date(),
        () => {},
      ),
    ).toThrow(/rolled back/);

    expect(restoredBeforeDependencyRollback).toBe(true);
    expect(fs.existsSync(matrixTarget)).toBe(false);
  });

  it('rejects a missing registration anchor before package planning, backup or writes', () => {
    const root = makeRoot();
    fs.writeFileSync(path.join(root, 'setup/index.ts'), 'const STEPS = {};\n');
    let lockfilePlans = 0;
    const injected = executor(root, 'telegram');

    expect(() =>
      performProtectedChannelInstall(
        root,
        'telegram',
        false,
        {
          output: (...args) => injected.output(...args),
          run(command, args, cwd) {
            if (cwd !== root && args.includes('--lockfile-only')) lockfilePlans += 1;
            injected.run(command, args, cwd);
          },
        },
        new Date(),
        () => {},
      ),
    ).toThrow(/anchor/);

    expect(lockfilePlans).toBe(0);
    expect(fs.existsSync(path.join(root, 'src/core/channels/telegram.ts'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'data/maintenance-backups'))).toBe(false);
  });

  it('rejects a partial pre-existing install before fetch, backup or writes', () => {
    const root = makeRoot();
    fs.writeFileSync(path.join(root, 'src/core/channels/discord.ts'), 'partial\n');
    let calls = 0;
    const injected = executor(root, 'discord');
    expect(() =>
      performProtectedChannelInstall(
        root,
        'discord',
        false,
        {
          output(...args) {
            calls += 1;
            return injected.output(...args);
          },
          run(...args) {
            calls += 1;
            return injected.run(...args);
          },
        },
        new Date(),
        () => {},
      ),
    ).toThrow(/partially installed/);
    expect(calls).toBe(0);
    expect(fs.readFileSync(path.join(root, 'src/core/channels/discord.ts'), 'utf8')).toBe('partial\n');
    expect(fs.existsSync(path.join(root, 'data/maintenance-backups'))).toBe(false);
  });

  it('persists add-entry credentials through the same .env transaction', () => {
    const root = makeRoot();
    performProtectedChannelInstall(root, 'discord', false, executor(root, 'discord'), new Date(), () => {});
    process.env.DISCORD_BOT_TOKEN = 'token';
    process.env.DISCORD_APPLICATION_ID = 'application';
    process.env.DISCORD_PUBLIC_KEY = 'public';
    try {
      expect(
        performProtectedChannelInstall(root, 'discord', true, executor(root, 'discord'), new Date(), () => {}),
      ).toBe('already-installed');
    } finally {
      delete process.env.DISCORD_BOT_TOKEN;
      delete process.env.DISCORD_APPLICATION_ID;
      delete process.env.DISCORD_PUBLIC_KEY;
    }
    expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toContain('DISCORD_BOT_TOKEN=token');
    expect(fs.statSync(path.join(root, '.env')).mode & 0o777).toBe(0o600);
  });

  it('classifies runtime-valid indented install environment as installed', () => {
    const root = makeRoot();
    performProtectedChannelInstall(root, 'wechat', false, executor(root, 'wechat'), new Date(), () => {});
    fs.writeFileSync(path.join(root, '.env'), "  WECHAT_ENABLED = 'true'\n");

    expect(classifyChannelInstall(root, 'wechat')).toBe('installed');
  });

  it('preserves the original and rollback errors plus backup path when env-only recovery fails', () => {
    const root = makeRoot();
    performProtectedChannelInstall(root, 'discord', false, executor(root, 'discord'), new Date(), () => {});
    process.env.DISCORD_BOT_TOKEN = 'token';
    process.env.DISCORD_APPLICATION_ID = 'application';
    process.env.DISCORD_PUBLIC_KEY = 'public';
    let environmentWasWritten = false;
    let caught: unknown;
    try {
      performProtectedChannelInstall(root, 'discord', true, executor(root, 'discord'), new Date(), () => {
        if (environmentWasWritten) throw new Error('rollback authority unavailable');
        const source = fs.existsSync(path.join(root, '.env')) ? fs.readFileSync(path.join(root, '.env'), 'utf8') : '';
        if (source.includes('DISCORD_BOT_TOKEN=token')) {
          environmentWasWritten = true;
          throw new Error('authority expired after environment write');
        }
      });
    } catch (error) {
      caught = error;
    } finally {
      delete process.env.DISCORD_BOT_TOKEN;
      delete process.env.DISCORD_APPLICATION_ID;
      delete process.env.DISCORD_PUBLIC_KEY;
    }

    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as Error).message).toMatch(/authority expired after environment write/);
    expect((caught as Error).message).toMatch(/rollback authority unavailable/);
    expect((caught as Error).message).toMatch(/restore from .*data\/maintenance-backups\/configure-channel-discord\//);
    expect((caught as AggregateError).errors).toHaveLength(2);
  });

  it('validates Telegram trunk lifecycle code without fetching or replacing it', () => {
    const root = makeRoot();
    const pairingPath = path.join(root, 'setup/pair-telegram.ts');
    const original = fs.readFileSync(pairingPath);
    const remoteRequests: string[] = [];
    const injected = executor(root, 'telegram');
    const telegramExecutor: ChannelInstallExecutor = {
      run: (...args) => injected.run(...args),
      output(command, args, cwd) {
        remoteRequests.push(args.at(-1) ?? '');
        return injected.output(command, args, cwd);
      },
    };

    performProtectedChannelInstall(root, 'telegram', false, telegramExecutor, new Date(), () => {});

    expect(remoteRequests).not.toContain('origin/channels:setup/pair-telegram.ts');
    expect(remoteRequests.filter((request) => request.endsWith(':src/core/channels/telegram.ts'))).toEqual([
      `${'a'.repeat(40)}:src/core/channels/telegram.ts`,
    ]);
    expect(fs.readFileSync(pairingPath)).toEqual(original);
    expect(CHANNEL_INSTALL_MANIFEST.telegram.sourceFiles).not.toContain('setup/pair-telegram.ts');
    expect(CHANNEL_INSTALL_MANIFEST.telegram.requiredLocalFiles).toContain('setup/pair-telegram.ts');
  });

  it('fails before fetch or backup when Telegram trunk lifecycle code is missing', () => {
    const root = makeRoot();
    fs.rmSync(path.join(root, 'setup/pair-telegram.ts'));
    let calls = 0;
    const injected = executor(root, 'telegram');

    expect(() =>
      performProtectedChannelInstall(
        root,
        'telegram',
        false,
        {
          output(...args) {
            calls += 1;
            return injected.output(...args);
          },
          run(...args) {
            calls += 1;
            return injected.run(...args);
          },
        },
        new Date(),
        () => {},
      ),
    ).toThrow(/pair-telegram\.ts/);

    expect(calls).toBe(0);
    expect(fs.existsSync(path.join(root, 'data/maintenance-backups'))).toBe(false);
  });

  it('rejects a non-commit channel revision before reading remote files or creating a backup', () => {
    const root = makeRoot();
    let remoteReads = 0;
    const injected = executor(root, 'discord');

    expect(() =>
      performProtectedChannelInstall(
        root,
        'discord',
        false,
        {
          run: (...args) => injected.run(...args),
          output(command, args, cwd) {
            if (args[0] === 'rev-parse') return Buffer.from('origin/channels\n');
            remoteReads += 1;
            return injected.output(command, args, cwd);
          },
        },
        new Date(),
        () => {},
      ),
    ).toThrow(/full lowercase commit id/);

    expect(remoteReads).toBe(0);
    expect(fs.existsSync(path.join(root, 'data/maintenance-backups'))).toBe(false);
  });

  it('routes every real shell entry through the shared transaction helper', () => {
    const genericAdd = fs.readFileSync(path.join(process.cwd(), 'setup/add-channel.sh'), 'utf8');
    expect(genericAdd).toContain('nanoclaw_run_channel_install "$channel" add');
    for (const channel of Object.keys(CHANNEL_INSTALL_MANIFEST) as ManifestChannel[]) {
      const installer = fs.readFileSync(path.join(process.cwd(), 'setup', `install-${channel}.sh`), 'utf8');
      expect(installer).toContain('setup/lib/channel-install-entry.sh');
      expect(installer).toContain(`nanoclaw_run_channel_install ${channel} install`);
      expect(installer).not.toMatch(/git show|pnpm install|>\s*src\/|\.env\.tmp/);
      if (channel === 'wechat') expect(CHANNEL_INSTALL_MANIFEST.wechat.installEnv).toEqual({ WECHAT_ENABLED: 'true' });
    }
    for (const channel of ['discord', 'teams', 'telegram'] as const) {
      const add = fs.readFileSync(path.join(process.cwd(), 'setup', `add-${channel}.sh`), 'utf8');
      expect(add).toContain(`nanoclaw_run_channel_install ${channel} add`);
      expect(add).not.toMatch(/git show|pnpm install|>\s*src\/|\.env\.tmp/);
    }
  });
});
