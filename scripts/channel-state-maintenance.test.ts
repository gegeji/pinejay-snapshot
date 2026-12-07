import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  performPrivateChannelStateOperation,
  validateWhatsAppAuthArgs,
  type ChannelStateWriteAuthority,
  type ChannelStateCommandRunner,
} from './channel-state-maintenance.js';

const roots: string[] = [];
const { packageManager } = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
beforeEach(() => vi.stubEnv('COREPACK_ENABLE_NETWORK', '0'));

function pnpmArgs(command: string, args: string[]): string[] | null {
  if (command === process.execPath && args[0] && /^pnpm(?:\.c?js)?$/.test(path.basename(args[0]))) {
    return args.slice(1);
  }
  return null;
}

function makeRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-channel-state-')));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'data'), { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}\n');
  fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'verifyDepsBeforeRun: false\n');
  return root;
}

function testAuthority(): ChannelStateWriteAuthority {
  return { assertOwned: () => undefined };
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('channel state maintenance', () => {
  it('moves only the exact WeChat auth file into a private backup', () => {
    const root = makeRoot();
    const wechat = path.join(root, 'data', 'wechat');
    fs.mkdirSync(wechat, { mode: 0o700 });
    fs.writeFileSync(path.join(wechat, 'auth.json'), '{"token":"secret"}\n', { mode: 0o644 });
    fs.writeFileSync(path.join(wechat, 'sync-buf.txt'), 'keep\n');

    const backup = performPrivateChannelStateOperation(
      {
        projectRoot: root,
        dataDir: path.join(root, 'data'),
        operation: 'wechat-reauth',
        worker: true,
        authArgs: [],
      },
      testAuthority(),
      () => fs.writeFileSync(path.join(wechat, 'auth.json'), JSON.stringify({ botToken: 'new', accountId: 'acct' })),
    );

    expect(backup).not.toBeNull();
    expect(JSON.parse(fs.readFileSync(path.join(wechat, 'auth.json'), 'utf8')).botToken).toBe('new');
    expect(fs.readFileSync(path.join(wechat, 'sync-buf.txt'), 'utf8')).toBe('keep\n');
    expect(fs.readFileSync(path.join(backup!, 'auth.json'), 'utf8')).toContain('secret');
    expect(fs.statSync(backup!).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(backup!, 'auth.json')).mode & 0o777).toBe(0o600);
  });

  it('explicitly authenticates WeChat on first setup without an old auth file', () => {
    const root = makeRoot();
    const runCommand = vi.fn<ChannelStateCommandRunner>(() =>
      fs.writeFileSync(
        path.join(root, 'data/wechat/auth.json'),
        JSON.stringify({ botToken: 'first', accountId: 'acct' }),
      ),
    );
    const backup = performPrivateChannelStateOperation(
      {
        projectRoot: root,
        dataDir: path.join(root, 'data'),
        operation: 'wechat-reauth',
        worker: true,
        authArgs: [],
      },
      testAuthority(),
      runCommand,
    );
    expect(backup).toBeNull();
    expect(runCommand).toHaveBeenCalledOnce();
    expect(runCommand.mock.calls[0]![0]).toBe(process.execPath);
    expect(runCommand.mock.calls[0]![1]).toEqual(['--import', 'tsx', 'setup/wechat-auth.ts']);
  });

  it('archives only ordinary WhatsApp session files and preserves credentials', () => {
    const root = makeRoot();
    const auth = path.join(root, 'store', 'auth');
    fs.mkdirSync(auth, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(auth, 'creds.json'), 'keep\n');
    fs.writeFileSync(path.join(auth, 'session-one.json'), 'one\n');
    fs.writeFileSync(path.join(auth, 'session-two.json'), 'two\n');

    const backup = performPrivateChannelStateOperation(
      {
        projectRoot: root,
        dataDir: path.join(root, 'data'),
        operation: 'whatsapp-session-repair',
        worker: true,
        authArgs: [],
      },
      testAuthority(),
    );

    expect(fs.readFileSync(path.join(auth, 'creds.json'), 'utf8')).toBe('keep\n');
    expect(fs.readdirSync(auth)).toEqual(['creds.json']);
    expect(fs.readdirSync(backup!).sort()).toEqual(['session-one.json', 'session-two.json']);
    expect(fs.statSync(backup!).mode & 0o777).toBe(0o700);
  });

  it('restores every earlier session when a later session cannot be archived', () => {
    const root = makeRoot();
    const auth = path.join(root, 'store', 'auth');
    const outside = path.join(root, 'outside-session.json');
    fs.mkdirSync(auth, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(auth, 'session-one.json'), 'one\n');
    fs.writeFileSync(outside, 'outside\n');
    fs.symlinkSync(outside, path.join(auth, 'session-two.json'));

    expect(() =>
      performPrivateChannelStateOperation(
        {
          projectRoot: root,
          dataDir: path.join(root, 'data'),
          operation: 'whatsapp-session-repair',
          worker: true,
          authArgs: [],
        },
        testAuthority(),
      ),
    ).toThrow(/symbolic-link state path/);

    expect(fs.readFileSync(path.join(auth, 'session-one.json'), 'utf8')).toBe('one\n');
    expect(fs.lstatSync(path.join(auth, 'session-two.json')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(outside, 'utf8')).toBe('outside\n');
  });

  function createWeChatRemovalFixture(root: string): {
    state: string;
    source: string;
    index: string;
    env: string;
    packageJson: string;
    lock: string;
  } {
    const state = path.join(root, 'data', 'wechat');
    const channels = path.join(root, 'src', 'core', 'channels');
    const sourceDir = path.join(root, 'src', 'shared', 'channels');
    const source = path.join(sourceDir, 'wechat.ts');
    const index = path.join(channels, 'index.ts');
    const env = path.join(root, '.env');
    const packageJson = path.join(root, 'package.json');
    const lock = path.join(root, 'pnpm-lock.yaml');
    fs.mkdirSync(state, { recursive: true, mode: 0o700 });
    fs.mkdirSync(channels, { recursive: true, mode: 0o700 });
    fs.mkdirSync(sourceDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(state, 'auth.json'), '{"token":"keep"}\n', { mode: 0o600 });
    fs.writeFileSync(source, 'export const wechat = true;\n');
    fs.writeFileSync(index, "import './wechat.js';\nimport './telegram.js';\n");
    fs.writeFileSync(env, 'WECHAT_ENABLED=true\nKEEP=value\n', { mode: 0o600 });
    fs.writeFileSync(packageJson, '{"dependencies":{"wechat-ilink-client":"1.0.0"}}\n');
    fs.writeFileSync(lock, 'lockfileVersion: 9\nwechat-ilink-client: 1.0.0\n');
    return { state, source, index, env, packageJson, lock };
  }

  it('does not move WeChat state when isolated package planning fails', () => {
    const root = makeRoot();
    const fixture = createWeChatRemovalFixture(root);
    const originals = Object.fromEntries(
      Object.entries(fixture)
        .filter(([name]) => name !== 'state')
        .map(([name, target]) => [name, fs.readFileSync(target, 'utf8')]),
    );
    const commands: string[] = [];

    expect(() =>
      performPrivateChannelStateOperation(
        { projectRoot: root, dataDir: path.join(root, 'data'), operation: 'remove-wechat', worker: true, authArgs: [] },
        testAuthority(),
        (command, args) => {
          commands.push(
            pnpmArgs(command, args) ? `pnpm ${pnpmArgs(command, args)!.join(' ')}` : `${command} ${args.join(' ')}`,
          );
          if (args.includes('--lockfile-only')) throw new Error('fixture package-plan failure');
        },
      ),
    ).toThrow(/fixture package-plan failure/);

    expect(fs.readFileSync(path.join(fixture.state, 'auth.json'), 'utf8')).toBe('{"token":"keep"}\n');
    for (const [name, target] of Object.entries(fixture).filter(([name]) => name !== 'state')) {
      expect(fs.readFileSync(target, 'utf8')).toBe(originals[name]);
    }
    expect(commands).toContain('pnpm install --lockfile-only --ignore-scripts');
  });

  it('rolls back WeChat removal when the post-remove build fails', () => {
    const root = makeRoot();
    const fixture = createWeChatRemovalFixture(root);
    const originals = Object.fromEntries(
      Object.entries(fixture)
        .filter(([name]) => name !== 'state')
        .map(([name, target]) => [name, fs.readFileSync(target, 'utf8')]),
    );

    let buildAttempts = 0;
    expect(() =>
      performPrivateChannelStateOperation(
        { projectRoot: root, dataDir: path.join(root, 'data'), operation: 'remove-wechat', worker: true, authArgs: [] },
        testAuthority(),
        (command, args) => {
          if (pnpmArgs(command, args)?.join(' ') === 'run build' && buildAttempts++ === 0) {
            throw new Error('fixture build failure');
          }
        },
      ),
    ).toThrow(/fixture build failure/);

    expect(fs.readFileSync(path.join(fixture.state, 'auth.json'), 'utf8')).toBe('{"token":"keep"}\n');
    for (const [name, target] of Object.entries(fixture).filter(([name]) => name !== 'state')) {
      expect(fs.readFileSync(target, 'utf8')).toBe(originals[name]);
    }
    expect(buildAttempts).toBe(2);
  });

  it('restores the previous WhatsApp auth tree and preserves the failed replacement attempt', () => {
    const root = makeRoot();
    const auth = path.join(root, 'store', 'auth');
    const keys = path.join(auth, 'keys');
    fs.mkdirSync(keys, { recursive: true, mode: 0o755 });
    const oldCredentials = '{"registered":true,"me":{"id":"old@s.whatsapp.net"}}\n';
    fs.writeFileSync(path.join(auth, 'creds.json'), oldCredentials, { mode: 0o644 });
    fs.writeFileSync(path.join(keys, 'old-key.json'), 'old-key\n', { mode: 0o644 });

    expect(() =>
      performPrivateChannelStateOperation(
        {
          projectRoot: root,
          dataDir: path.join(root, 'data'),
          operation: 'whatsapp-auth',
          worker: true,
          authArgs: ['--method', 'qr'],
        },
        testAuthority(),
        (command, commandArgs, cwd) => {
          expect(command).toBe(process.execPath);
          expect(pnpmArgs(command, commandArgs)).toEqual(['exec', 'tsx', 'setup/whatsapp-auth.ts', '--method', 'qr']);
          expect(cwd).toBe(root);
          fs.writeFileSync(path.join(auth, 'creds.json'), '{"registered":false}\n', { mode: 0o644 });
          fs.writeFileSync(path.join(auth, 'partial-session.json'), 'partial\n', { mode: 0o644 });
          throw new Error('fixture auth failure');
        },
      ),
    ).toThrow(/fixture auth failure/);

    expect(fs.readFileSync(path.join(auth, 'creds.json'), 'utf8')).toBe(oldCredentials);
    expect(fs.readFileSync(path.join(auth, 'keys', 'old-key.json'), 'utf8')).toBe('old-key\n');
    expect(fs.existsSync(path.join(auth, 'partial-session.json'))).toBe(false);
    expect(fs.statSync(auth).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(auth, 'creds.json')).mode & 0o777).toBe(0o600);

    const operationRoot = path.join(root, 'data', 'channel-state-backups', 'whatsapp-auth');
    const [backupName] = fs.readdirSync(operationRoot);
    const backup = path.join(operationRoot, backupName!);
    expect(fs.readFileSync(path.join(backup, 'auth', 'creds.json'), 'utf8')).toBe(oldCredentials);
    expect(fs.readFileSync(path.join(backup, 'failed-attempt', 'auth', 'creds.json'), 'utf8')).toContain(
      '"registered":false',
    );
    expect(fs.readFileSync(path.join(backup, 'failed-attempt', 'auth', 'partial-session.json'), 'utf8')).toBe(
      'partial\n',
    );
  });

  it('archives a failed first WhatsApp auth attempt and restores the original absence', () => {
    const root = makeRoot();
    const auth = path.join(root, 'store', 'auth');

    expect(() =>
      performPrivateChannelStateOperation(
        {
          projectRoot: root,
          dataDir: path.join(root, 'data'),
          operation: 'whatsapp-auth',
          worker: true,
          authArgs: ['--method', 'qr'],
        },
        testAuthority(),
        (_command, _commandArgs, _cwd) => {
          fs.writeFileSync(path.join(auth, 'creds.json'), '{"registered":false}\n');
          throw new Error('fixture first-auth failure');
        },
      ),
    ).toThrow(/fixture first-auth failure/);

    expect(fs.existsSync(auth)).toBe(false);
    const operationRoot = path.join(root, 'data', 'channel-state-backups', 'whatsapp-auth');
    const [backupName] = fs.readdirSync(operationRoot);
    expect(
      fs.readFileSync(path.join(operationRoot, backupName!, 'failed-attempt', 'auth', 'creds.json'), 'utf8'),
    ).toContain('"registered":false');
  });

  it('keeps the new WhatsApp auth only after durable registered credentials verify', () => {
    const root = makeRoot();
    const auth = path.join(root, 'store', 'auth');
    fs.mkdirSync(auth, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(auth, 'creds.json'), 'old\n', { mode: 0o600 });

    const backup = performPrivateChannelStateOperation(
      {
        projectRoot: root,
        dataDir: path.join(root, 'data'),
        operation: 'whatsapp-auth',
        worker: true,
        authArgs: ['--method', 'qr'],
      },
      testAuthority(),
      () => {
        fs.writeFileSync(path.join(auth, 'creds.json'), '{"registered":true,"me":{"id":"new@s.whatsapp.net"}}\n', {
          mode: 0o644,
        });
      },
    );

    expect(backup).not.toBeNull();
    expect(fs.readFileSync(path.join(backup!, 'auth', 'creds.json'), 'utf8')).toBe('old\n');
    expect(fs.readFileSync(path.join(auth, 'creds.json'), 'utf8')).toContain('new@s.whatsapp.net');
    expect(fs.statSync(auth).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(auth, 'creds.json')).mode & 0o777).toBe(0o600);
  });

  it('updates the own-number setting through an exact-file transaction', () => {
    const root = makeRoot();
    const envPath = path.join(root, '.env');
    fs.writeFileSync(envPath, 'KEEP=value\nASSISTANT_HAS_OWN_NUMBER=false\n', { mode: 0o644 });

    const backup = performPrivateChannelStateOperation(
      {
        projectRoot: root,
        dataDir: path.join(root, 'data'),
        operation: 'whatsapp-own-number',
        worker: true,
        authArgs: [],
      },
      testAuthority(),
    );

    expect(backup).not.toBeNull();
    expect(fs.readFileSync(envPath, 'utf8')).toBe('KEEP=value\nASSISTANT_HAS_OWN_NUMBER=true\n');
    expect(fs.statSync(envPath).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(backup!, 'files', '.env'), 'utf8')).toContain('ASSISTANT_HAS_OWN_NUMBER=false');
  });

  it('preserves a concurrent own-number environment edit instead of overwriting it', () => {
    const root = makeRoot();
    const envPath = path.join(root, '.env');
    const concurrentContents = 'KEEP=user-edit\nASSISTANT_HAS_OWN_NUMBER=false\n';
    fs.writeFileSync(envPath, 'KEEP=original\nASSISTANT_HAS_OWN_NUMBER=false\n', { mode: 0o640 });
    let changed = false;
    const authority = {
      assertOwned(): void {
        if (changed) return;
        const operationRoot = path.join(root, 'data', 'maintenance-backups', 'whatsapp-own-number');
        if (!fs.existsSync(operationRoot)) return;
        const backupNames = fs.readdirSync(operationRoot);
        const manifestExists = backupNames.some((name) =>
          fs.existsSync(path.join(operationRoot, name, 'manifest.json')),
        );
        if (!manifestExists) return;
        changed = true;
        fs.writeFileSync(envPath, concurrentContents);
      },
    };

    expect(() =>
      performPrivateChannelStateOperation(
        {
          projectRoot: root,
          dataDir: path.join(root, 'data'),
          operation: 'whatsapp-own-number',
          worker: true,
          authArgs: [],
        },
        authority,
      ),
    ).toThrow(/changed outside this transaction/);
    expect(changed).toBe(true);
    expect(fs.readFileSync(envPath, 'utf8')).toBe(concurrentContents);
    expect(fs.statSync(envPath).mode & 0o777).toBe(0o640);
  });

  it('fails before moving a symbolic-link credential', () => {
    const root = makeRoot();
    const wechat = path.join(root, 'data', 'wechat');
    fs.mkdirSync(wechat, { mode: 0o700 });
    const outside = path.join(root, 'outside.json');
    fs.writeFileSync(outside, 'outside\n');
    fs.symlinkSync(outside, path.join(wechat, 'auth.json'));

    expect(() =>
      performPrivateChannelStateOperation(
        {
          projectRoot: root,
          dataDir: path.join(root, 'data'),
          operation: 'wechat-reauth',
          worker: true,
          authArgs: [],
        },
        testAuthority(),
      ),
    ).toThrow(/symbolic-link state path/);
    expect(fs.readFileSync(outside, 'utf8')).toBe('outside\n');
  });

  it('fails before moving a hard-linked credential', () => {
    const root = makeRoot();
    const wechat = path.join(root, 'data', 'wechat');
    fs.mkdirSync(wechat, { mode: 0o700 });
    const outside = path.join(root, 'outside.json');
    fs.writeFileSync(outside, 'outside\n', { mode: 0o640 });
    fs.linkSync(outside, path.join(wechat, 'auth.json'));

    expect(() =>
      performPrivateChannelStateOperation(
        {
          projectRoot: root,
          dataDir: path.join(root, 'data'),
          operation: 'wechat-reauth',
          worker: true,
          authArgs: [],
        },
        testAuthority(),
      ),
    ).toThrow(/hard-linked state path/);
    expect(fs.readFileSync(outside, 'utf8')).toBe('outside\n');
    expect(fs.statSync(outside).mode & 0o777).toBe(0o640);
  });

  it('re-checks source paths after authority validation before archiving', () => {
    const root = makeRoot();
    const wechat = path.join(root, 'data', 'wechat');
    fs.mkdirSync(wechat, { mode: 0o700 });
    const auth = path.join(wechat, 'auth.json');
    const outside = path.join(root, 'outside.json');
    fs.writeFileSync(auth, 'inside\n');
    fs.writeFileSync(outside, 'outside\n');
    let checks = 0;
    const authority = {
      assertOwned(): void {
        checks += 1;
        if (checks === 2) {
          fs.unlinkSync(auth);
          fs.symlinkSync(outside, auth);
        }
      },
    };

    expect(() =>
      performPrivateChannelStateOperation(
        {
          projectRoot: root,
          dataDir: path.join(root, 'data'),
          operation: 'wechat-reauth',
          worker: true,
          authArgs: [],
        },
        authority,
      ),
    ).toThrow(/symbolic-link state path/);
    expect(fs.readFileSync(outside, 'utf8')).toBe('outside\n');
  });

  it('rejects a symbolic-link ancestor before reading or moving outside state', () => {
    const root = makeRoot();
    const outside = path.join(root, 'outside-wechat');
    fs.mkdirSync(outside, { mode: 0o700 });
    const outsideAuth = path.join(outside, 'auth.json');
    fs.writeFileSync(outsideAuth, '{"token":"outside"}\n', { mode: 0o600 });
    fs.symlinkSync(outside, path.join(root, 'data', 'wechat'));

    expect(() =>
      performPrivateChannelStateOperation(
        {
          projectRoot: root,
          dataDir: path.join(root, 'data'),
          operation: 'wechat-reauth',
          worker: true,
          authArgs: [],
        },
        testAuthority(),
      ),
    ).toThrow(/symbolic-link state path ancestor/);
    expect(fs.readFileSync(outsideAuth, 'utf8')).toContain('outside');
    expect(fs.existsSync(path.join(root, 'data', 'channel-state-backups'))).toBe(false);
  });

  it('accepts only the two implemented WhatsApp methods before lifecycle work starts', () => {
    expect(validateWhatsAppAuthArgs([])).toEqual(['--method', 'qr']);
    expect(validateWhatsAppAuthArgs(['--method', 'qr'])).toEqual(['--method', 'qr']);
    expect(validateWhatsAppAuthArgs(['--method', 'pairing-code', '--phone', '14155551234'])).toEqual([
      '--method',
      'pairing-code',
      '--phone',
      '14155551234',
    ]);
    expect(() => validateWhatsAppAuthArgs(['--method', 'qr-browser'])).toThrow(/Unsupported/);
    expect(() => validateWhatsAppAuthArgs(['--method', 'qr-terminal'])).toThrow(/Unsupported/);
    expect(() => validateWhatsAppAuthArgs(['--method', 'pairing-code'])).toThrow(/--phone/);
    expect(() => validateWhatsAppAuthArgs(['--method', 'pairing-code', '--phone', '+1 415 555 1234'])).toThrow(
      /8 to 15 digits/,
    );
    expect(() => validateWhatsAppAuthArgs(['--method', 'qr', '--phone', '14155551234'])).toThrow(/only valid/);
  });

  it('rejects unsupported WhatsApp arguments before stop.sh or backup creation', () => {
    const root = makeRoot();
    const stoppedMarker = path.join(root, 'stop-called');
    const stopScript = path.join(root, 'stop.sh');
    fs.writeFileSync(stopScript, `#!/usr/bin/env bash\ntouch ${JSON.stringify(stoppedMarker)}\n`, {
      mode: 0o700,
    });
    const script = path.join(import.meta.dirname, 'channel-state-maintenance.ts');

    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        script,
        '--project-root',
        root,
        '--operation',
        'whatsapp-auth',
        '--',
        '--method',
        'qr-browser',
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: {
          ...process.env,
          NANOCLAW_PRIVATE_MAINTENANCE: '1',
          NANOCLAW_CHANNEL_STATE_WORKER: '1',
        },
      },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Unsupported WhatsApp auth method');
    expect(fs.existsSync(stoppedMarker)).toBe(false);
    expect(fs.existsSync(path.join(root, 'data', 'channel-state-backups'))).toBe(false);
  });

  it('rejects a direct locked-worker invocation before moving channel state', () => {
    const root = makeRoot();
    const wechat = path.join(root, 'data', 'wechat');
    fs.mkdirSync(wechat, { mode: 0o700 });
    const auth = path.join(wechat, 'auth.json');
    fs.writeFileSync(auth, '{"token":"keep"}\n');
    const script = path.join(import.meta.dirname, 'channel-state-maintenance.ts');

    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        script,
        '__locked-channel-state-worker__',
        '--project-root',
        root,
        '--operation',
        'wechat-reauth',
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: {
          ...process.env,
          NANOCLAW_PRIVATE_MAINTENANCE: '1',
          NANOCLAW_CHANNEL_STATE_WORKER: '1',
        },
      },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('has no Host maintenance lock');
    expect(fs.readFileSync(auth, 'utf8')).toContain('keep');
    expect(fs.existsSync(path.join(root, 'data', 'channel-state-backups'))).toBe(false);
  });

  it('rejects forged worker parameters and environment while another maintenance group owns the lock', async () => {
    const root = makeRoot();
    fs.writeFileSync(path.join(root, 'data', 'install-id'), '718112d3-78ab-4f5e-8d1a-138d2f5615f0\n');
    const wechat = path.join(root, 'data', 'wechat');
    fs.mkdirSync(wechat, { mode: 0o700 });
    const auth = path.join(wechat, 'auth.json');
    fs.writeFileSync(auth, '{"token":"keep"}\n');
    const repoScripts = import.meta.dirname;
    const scriptsDir = path.join(root, 'scripts');
    fs.mkdirSync(scriptsDir);
    const modules = path.join(root, 'borrowed-node_modules');
    fs.mkdirSync(path.join(modules, '.pnpm'), { recursive: true });
    fs.symlinkSync(fs.realpathSync(path.join(process.cwd(), 'node_modules', 'tsx')), path.join(modules, 'tsx'));
    const metadata = ['.modules.yaml', '.pnpm/lock.yaml'];
    const before = metadata.map((file) => {
      const contents = fs.readFileSync(path.join(process.cwd(), 'node_modules', file), 'utf8');
      fs.writeFileSync(path.join(modules, file), contents);
      return contents;
    });
    fs.symlinkSync(modules, path.join(root, 'node_modules'), 'dir');
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    vi.stubEnv('COREPACK_HOME', process.env.COREPACK_HOME ?? path.join(os.homedir(), '.cache', 'node', 'corepack'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('PNPM_CONFIG_STORE_DIR', path.join(root, 'different-store'));
    fs.symlinkSync(path.join(process.cwd(), 'src'), path.join(root, 'src'), 'dir');
    for (const script of ['launch-host-maintenance-command.ts', 'run-host-maintenance-command.ts']) {
      fs.copyFileSync(path.join(repoScripts, script), path.join(scriptsDir, script));
    }
    const ready = path.join(root, 'holder-ready');
    const release = path.join(root, 'holder-release');
    const holderProgram = [
      `const fs=require('fs');`,
      `fs.writeFileSync(${JSON.stringify(ready)},'ready');`,
      `const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(timer);}},20);`,
    ].join('');
    fs.writeFileSync(path.join(root, 'holder.cjs'), holderProgram);
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ type: 'module', packageManager, scripts: { build: 'node holder.cjs' } }),
    );
    const holder = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        path.join(scriptsDir, 'launch-host-maintenance-command.ts'),
        '--project-root',
        root,
        '--operation-json',
        JSON.stringify({ kind: 'build' }),
      ],
      { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderr = '';
    holder.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    try {
      for (let attempt = 0; attempt < 1_000 && !fs.existsSync(ready); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      for (const [index, file] of metadata.entries()) {
        const after = fs.existsSync(path.join(modules, file))
          ? fs.readFileSync(path.join(modules, file), 'utf8')
          : null;
        expect(after === before[index], `${file} changed during pnpm run\n${stderr}`).toBe(true);
      }
      expect(fs.existsSync(ready), stderr).toBe(true);

      const result = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          path.join(repoScripts, 'channel-state-maintenance.ts'),
          '__locked-channel-state-worker__',
          '--project-root',
          root,
          '--operation',
          'wechat-reauth',
        ],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
          env: {
            ...process.env,
            NANOCLAW_PRIVATE_MAINTENANCE: '1',
            NANOCLAW_CHANNEL_STATE_WORKER: '1',
          },
        },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Protected maintenance capability is missing or invalid');
      expect(fs.readFileSync(auth, 'utf8')).toContain('keep');
      expect(fs.existsSync(path.join(root, 'data', 'channel-state-backups'))).toBe(false);
    } finally {
      fs.writeFileSync(release, 'release');
      if (holder.exitCode === null) {
        await new Promise<void>((resolve) => holder.once('exit', () => resolve()));
      }
    }
    expect(holder.exitCode, stderr).toBe(0);
    expect(fs.existsSync(path.join(root, 'data', 'host-runtime.lock'))).toBe(false);
  }, 30_000);

  it('rejects a forged live owner in the same process group when no launcher capability exists', () => {
    const root = makeRoot();
    const installId = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';
    fs.writeFileSync(path.join(root, 'data', 'install-id'), `${installId}\n`);
    const wechat = path.join(root, 'data', 'wechat');
    fs.mkdirSync(wechat, { mode: 0o700 });
    const auth = path.join(wechat, 'auth.json');
    fs.writeFileSync(auth, '{"token":"keep"}\n', { mode: 0o600 });
    const identityModule = pathToFileURL(
      path.join(import.meta.dirname, '..', 'src', 'shared', 'host-runtime', 'process-identity.ts'),
    ).href;
    const channelScript = path.join(import.meta.dirname, 'channel-state-maintenance.ts');
    const program = [
      `import fs from 'node:fs';`,
      `import path from 'node:path';`,
      `import {spawnSync} from 'node:child_process';`,
      `const {createHostProcessIdentity}=await import(${JSON.stringify(identityModule)});`,
      `const root=${JSON.stringify(root)};`,
      `const identity={...createHostProcessIdentity(${JSON.stringify(installId)}),maintenanceProcessGroupId:process.pid,maintenanceBaselinePids:[process.pid],maintenanceProjectRoot:root,maintenanceBaselineProjectPids:[process.pid]};`,
      `const lock=path.join(root,'data','host-runtime.lock');`,
      `fs.mkdirSync(lock,{mode:0o700});`,
      `fs.writeFileSync(path.join(lock,'owner.json'),JSON.stringify(identity)+'\\n',{mode:0o600});`,
      `const child=spawnSync(process.execPath,['--import','tsx',${JSON.stringify(channelScript)},'__locked-channel-state-worker__','--project-root',root,'--operation','wechat-reauth'],{encoding:'utf8'});`,
      `process.stderr.write(child.stderr||'');`,
      `process.exit(child.status??1);`,
    ].join('');

    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], {
      cwd: process.cwd(),
      encoding: 'utf8',
      detached: true,
    } as Parameters<typeof spawnSync>[2] & {
      detached: boolean;
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('invalid process identity');
    expect(fs.readFileSync(auth, 'utf8')).toContain('keep');
    expect(fs.existsSync(path.join(root, 'data', 'channel-state-backups'))).toBe(false);
  }, 15_000);

  it('keeps the real WeChat auth subprocess inside the maintenance lock process group', () => {
    const root = makeRoot();
    fs.writeFileSync(path.join(root, 'data', 'install-id'), '718112d3-78ab-4f5e-8d1a-138d2f5615f0\n');
    const wechat = path.join(root, 'data', 'wechat');
    fs.mkdirSync(wechat, { mode: 0o700 });
    fs.writeFileSync(path.join(wechat, 'auth.json'), '{"token":"move"}\n');
    const repoScripts = import.meta.dirname;
    const scriptsDir = path.join(root, 'scripts');
    fs.mkdirSync(scriptsDir);
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ type: 'module', packageManager }));
    fs.symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(root, 'node_modules'), 'dir');
    fs.symlinkSync(path.join(process.cwd(), 'src'), path.join(root, 'src'), 'dir');
    for (const script of ['launch-host-maintenance-command.ts', 'run-host-maintenance-command.ts']) {
      fs.copyFileSync(path.join(repoScripts, script), path.join(scriptsDir, script));
    }
    const channelModule = pathToFileURL(path.join(repoScripts, 'channel-state-maintenance.ts')).href;
    const setupDir = path.join(root, 'setup');
    fs.mkdirSync(setupDir);
    fs.writeFileSync(
      path.join(setupDir, 'wechat-auth.ts'),
      [
        `import fs from 'node:fs';`,
        `import path from 'node:path';`,
        `import { acquireChannelStateWriteAuthority } from ${JSON.stringify(channelModule)};`,
        `acquireChannelStateWriteAuthority(process.cwd()).assertOwned();`,
        `fs.writeFileSync(path.join(process.cwd(), 'data/wechat/auth.json'), JSON.stringify({botToken:'new',accountId:'acct'}));`,
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(scriptsDir, 'channel-state-maintenance.ts'),
      [
        `import nodePath from 'node:path';`,
        `import { acquireChannelStateWriteAuthority, performPrivateChannelStateOperation } from ${JSON.stringify(channelModule)};`,
        `const argv = process.argv.slice(2);`,
        `const root = argv[argv.indexOf('--project-root') + 1];`,
        `const authority = acquireChannelStateWriteAuthority(root);`,
        `const dataDir = nodePath.join(root, 'data');`,
        `performPrivateChannelStateOperation({ projectRoot: root, dataDir, operation: 'wechat-reauth', worker: true, authArgs: [] }, authority);`,
      ].join('\n'),
    );
    const launcher = path.join(scriptsDir, 'launch-host-maintenance-command.ts');

    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        launcher,
        '--project-root',
        root,
        '--operation-json',
        JSON.stringify({ kind: 'channel-state', operation: 'wechat-reauth' }),
      ],
      { cwd: process.cwd(), encoding: 'utf8', timeout: 10_000 },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(wechat, 'auth.json'), 'utf8')).botToken).toBe('new');
    const backupRoot = path.join(root, 'data', 'channel-state-backups', 'wechat-reauth');
    const backup = fs.readdirSync(backupRoot);
    expect(backup).toHaveLength(1);
    expect(fs.readFileSync(path.join(backupRoot, backup[0]!, 'auth.json'), 'utf8')).toContain('move');
    expect(fs.existsSync(path.join(root, 'data', 'host-runtime.lock'))).toBe(false);
  }, 15_000);

  it('keeps stop, private maintenance, and restart/deploy in fail-closed order', () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, 'channel-state-maintenance.ts'), 'utf8');
    const stop = source.indexOf("path.join(args.projectRoot, 'stop.sh')");
    const maintenance = source.indexOf('runHostMaintenanceOperation(args.projectRoot');
    const deploy = source.indexOf("trustedPnpmInvocation(['workflow', 'deploy'])");
    const start = source.indexOf("path.join(args.projectRoot, 'start.sh')");

    expect(stop).toBeGreaterThanOrEqual(0);
    expect(maintenance).toBeGreaterThan(stop);
    expect(deploy).toBeGreaterThan(maintenance);
    expect(start).toBeGreaterThan(maintenance);
    expect(source).not.toContain('--private-worker');
    expect(source).toContain('acquireChannelStateWriteAuthority');
    expect(source).not.toMatch(/chmod[^\n]*-R/);
    expect(source).not.toMatch(/\brmSync\b|\bunlinkSync\b/);
    expect(source).not.toMatch(/\b(?:INSERT|UPDATE|DELETE)\b/);
  });
});
