import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  classifyWhatsAppInstall,
  performProtectedWhatsAppInstall,
  WHATSAPP_DEPENDENCIES,
  type WhatsAppInstallExecutor,
} from './install-whatsapp-channel.js';

const roots: string[] = [];

function pnpmArgs(command: string, args: string[]): string[] | null {
  if (command === process.execPath && args[0] && /^pnpm(?:\.c?js)?$/.test(path.basename(args[0]))) {
    return args.slice(1);
  }
  return null;
}

function recordedCommand(command: string, args: string[]): string {
  const logical = pnpmArgs(command, args);
  return logical ? `pnpm ${logical.join(' ')}` : `${command} ${args.join(' ')}`;
}

function completeAdapterSource(): string {
  return [
    "import { registerChannelAdapter } from './channel-registry.js';",
    "registerChannelAdapter('whatsapp', {",
    "  factory: () => ({ channelType: 'whatsapp' }),",
    '});',
    '',
  ].join('\n');
}

function makeRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-whatsapp-install-')));
  roots.push(root);
  for (const directory of ['data', 'setup/manifests', 'src/core/channels', 'node_modules']) {
    fs.mkdirSync(path.join(root, directory), { recursive: true });
  }
  fs.writeFileSync(
    path.join(root, 'setup/manifests/whatsapp-install.json'),
    `${JSON.stringify({
      version: 2,
      remoteFiles: ['src/core/channels/whatsapp.ts'],
      retiredRemoteFiles: ['setup/groups.ts'],
      localLifecycleFiles: ['setup/whatsapp-auth.ts', 'setup/whatsapp-auth-contract.ts'],
    })}\n`,
  );
  fs.writeFileSync(path.join(root, 'setup/whatsapp-auth.ts'), '// local auth\n');
  fs.writeFileSync(path.join(root, 'setup/whatsapp-auth-contract.ts'), '// local contract\n');
  fs.writeFileSync(path.join(root, 'setup/index.ts'), 'const STEPS = {};\n');
  fs.writeFileSync(path.join(root, 'src/core/channels/index.ts'), "import './telegram.js';\n");
  fs.writeFileSync(path.join(root, 'package.json'), '{"dependencies":{}}\n');
  fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  return root;
}

function installDependencyFiles(root: string): void {
  for (const [relativePath, version] of [
    ['node_modules/@whiskeysockets/baileys/package.json', WHATSAPP_DEPENDENCIES['@whiskeysockets/baileys']],
    ['node_modules/qrcode/package.json', WHATSAPP_DEPENDENCIES.qrcode],
    ['node_modules/@types/qrcode/package.json', WHATSAPP_DEPENDENCIES['@types/qrcode']],
    ['node_modules/pino/package.json', WHATSAPP_DEPENDENCIES.pino],
  ] as const) {
    fs.mkdirSync(path.dirname(path.join(root, relativePath)), { recursive: true });
    fs.writeFileSync(path.join(root, relativePath), `${JSON.stringify({ version })}\n`);
  }
}

function removeDependencyFiles(root: string): void {
  for (const relativePath of [
    'node_modules/@whiskeysockets/baileys',
    'node_modules/qrcode',
    'node_modules/@types/qrcode',
    'node_modules/pino',
  ])
    fs.rmSync(path.join(root, relativePath), { recursive: true, force: true });
}

function executor(root: string, calls: string[], failBuild = false): WhatsAppInstallExecutor {
  let fail = failBuild;
  return {
    output(command, args) {
      calls.push(recordedCommand(command, args));
      if (args[0] === 'rev-parse') return Buffer.from(`${'a'.repeat(40)}\n`);
      return Buffer.from(completeAdapterSource());
    },
    run(command, args, cwd) {
      const logicalArgs = pnpmArgs(command, args);
      calls.push(recordedCommand(command, args));
      if (cwd !== root && logicalArgs) {
        fs.writeFileSync(path.join(cwd, 'pnpm-lock.yaml'), 'lockfileVersion: 9\nwhatsapp: true\n');
        return;
      }
      if (logicalArgs?.join(' ') === 'install --frozen-lockfile') {
        const parsed = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
          dependencies?: Record<string, string>;
        };
        if (Object.entries(WHATSAPP_DEPENDENCIES).every(([name, version]) => parsed.dependencies?.[name] === version)) {
          installDependencyFiles(root);
        } else {
          removeDependencyFiles(root);
        }
      }
      if (logicalArgs?.join(' ') === 'run build' && fail) {
        fail = false;
        throw new Error('synthetic build failure');
      }
    },
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('protected WhatsApp installer', () => {
  it('requires revision-local lifecycle files before any maintenance lease or mutation', () => {
    const root = makeRoot();
    fs.unlinkSync(path.join(root, 'setup/whatsapp-auth-contract.ts'));
    expect(() => classifyWhatsAppInstall(root)).toThrow(/lifecycle file is missing/);
    expect(fs.existsSync(path.join(root, 'src/core/channels/whatsapp.ts'))).toBe(false);
  });

  it('rejects an obsolete public groups/auth dispatcher instead of reporting the install complete', () => {
    const root = makeRoot();
    fs.writeFileSync(
      path.join(root, 'setup/index.ts'),
      "const STEPS = {\n  groups: () => import('./groups.js'),\n};\n",
    );
    expect(() => classifyWhatsAppInstall(root)).toThrow(/retired direct WhatsApp/);
  });

  it('does not call a declaration-only partial install complete', () => {
    const root = makeRoot();
    fs.writeFileSync(path.join(root, 'src/core/channels/whatsapp.ts'), completeAdapterSource());
    fs.appendFileSync(path.join(root, 'src/core/channels/index.ts'), "import './whatsapp.js';\n");
    fs.writeFileSync(path.join(root, 'package.json'), `${JSON.stringify({ dependencies: WHATSAPP_DEPENDENCIES })}\n`);

    expect(classifyWhatsAppInstall(root)).toBe('needs-install');
    installDependencyFiles(root);
    expect(classifyWhatsAppInstall(root)).toBe('installed');
    fs.writeFileSync(path.join(root, 'node_modules/pino/package.json'), '{"version":"9.6.1"}\n');
    expect(classifyWhatsAppInstall(root)).toBe('needs-install');
  });

  it('does not report an empty or registration-free adapter as installed', () => {
    for (const source of ['', '// syntactically valid but no adapter registration\n']) {
      const root = makeRoot();
      fs.writeFileSync(path.join(root, 'src/core/channels/whatsapp.ts'), source);
      fs.appendFileSync(path.join(root, 'src/core/channels/index.ts'), "import './whatsapp.js';\n");
      fs.writeFileSync(path.join(root, 'package.json'), `${JSON.stringify({ dependencies: WHATSAPP_DEPENDENCIES })}\n`);
      installDependencyFiles(root);

      expect(classifyWhatsAppInstall(root)).toBe('needs-install');
    }
  });

  it('rolls back when the fetched adapter output is incomplete before dependency installation', () => {
    const root = makeRoot();
    const calls: string[] = [];
    const incomplete: WhatsAppInstallExecutor = {
      output(command, args) {
        calls.push(`${command} ${args.join(' ')}`);
        if (args[0] === 'rev-parse') return Buffer.from(`${'a'.repeat(40)}\n`);
        return Buffer.alloc(0);
      },
      run(command, args) {
        calls.push(`${command} ${args.join(' ')}`);
      },
    };

    expect(() => performProtectedWhatsAppInstall(root, incomplete, new Date(), () => undefined)).toThrow(/incomplete/);
    expect(fs.existsSync(path.join(root, 'src/core/channels/whatsapp.ts'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'data/maintenance-backups'))).toBe(false);
    expect(calls).not.toContain(expect.stringContaining('install --frozen-lockfile'));
  });

  it('installs only the adapter through one lease-checked transaction', () => {
    const root = makeRoot();
    fs.writeFileSync(path.join(root, 'setup/groups.ts'), '// retired remote state writer\n');
    const calls: string[] = [];
    let leaseChecks = 0;
    expect(
      performProtectedWhatsAppInstall(root, executor(root, calls), new Date('2026-08-08T01:02:03.000Z'), () => {
        leaseChecks += 1;
      }),
    ).toBe('installed');

    expect(classifyWhatsAppInstall(root)).toBe('installed');
    expect(fs.readFileSync(path.join(root, 'src/core/channels/whatsapp.ts'), 'utf8')).toContain(
      "registerChannelAdapter('whatsapp'",
    );
    expect(fs.readFileSync(path.join(root, 'src/core/channels/index.ts'), 'utf8')).toContain("import './whatsapp.js';");
    expect(fs.existsSync(path.join(root, 'setup/groups.ts'))).toBe(false);
    expect(calls).toContain('git fetch origin channels');
    expect(calls).toContain(`git show ${'a'.repeat(40)}:src/core/channels/whatsapp.ts`);
    expect(calls.some((call) => call.includes('setup/groups.ts'))).toBe(false);
    expect(leaseChecks).toBeGreaterThan(10);
  });

  it('rejects symlink and hard-link install targets without overwriting the other file', () => {
    for (const kind of ['symlink', 'hardlink'] as const) {
      const root = makeRoot();
      const outside = path.join(root, `outside-${kind}.ts`);
      fs.writeFileSync(outside, 'DO-NOT-CHANGE\n');
      const adapter = path.join(root, 'src/core/channels/whatsapp.ts');
      if (kind === 'symlink') fs.symlinkSync(outside, adapter);
      else fs.linkSync(outside, adapter);

      expect(() => classifyWhatsAppInstall(root)).toThrow(kind === 'symlink' ? /ordinary file/ : /hard-linked/);
      expect(fs.readFileSync(outside, 'utf8')).toBe('DO-NOT-CHANGE\n');
    }
  });

  it('rejects a parent directory redirected outside the project before stopping or writing', () => {
    const root = makeRoot();
    const originalSource = path.join(root, 'src-original');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-whatsapp-install-outside-'));
    roots.push(outside);
    fs.renameSync(path.join(root, 'src'), originalSource);
    fs.symlinkSync(outside, path.join(root, 'src'));

    expect(() => classifyWhatsAppInstall(root)).toThrow(/unsafe parent directory/);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.readFileSync(path.join(originalSource, 'core/channels/index.ts'), 'utf8')).toContain('telegram');
  });

  it('rolls source and dependency manifests back when build fails', () => {
    const root = makeRoot();
    const originalIndex = fs.readFileSync(path.join(root, 'src/core/channels/index.ts'));
    const originalPackage = fs.readFileSync(path.join(root, 'package.json'));
    const calls: string[] = [];

    expect(() =>
      performProtectedWhatsAppInstall(root, executor(root, calls, true), new Date(), () => undefined),
    ).toThrow(/rolled back/);
    expect(fs.existsSync(path.join(root, 'src/core/channels/whatsapp.ts'))).toBe(false);
    expect(fs.readFileSync(path.join(root, 'src/core/channels/index.ts'))).toEqual(originalIndex);
    expect(fs.readFileSync(path.join(root, 'package.json'))).toEqual(originalPackage);
    expect(calls).toContain('pnpm install --frozen-lockfile');
  });

  it.each(['fetch', 'plan', 'dependency'] as const)(
    'handles every tracked install surface after a %s failure',
    (failure) => {
      const root = makeRoot();
      fs.writeFileSync(path.join(root, 'setup/groups.ts'), '// preserve retired file on failed install\n');
      const tracked = ['setup/groups.ts', 'src/core/channels/index.ts', 'package.json', 'pnpm-lock.yaml'];
      const originals = new Map(tracked.map((file) => [file, fs.readFileSync(path.join(root, file))]));
      const calls: string[] = [];
      const partialDependency = path.join(root, 'node_modules', 'partial-install');
      let firstDependencyInstall = true;
      const failing: WhatsAppInstallExecutor = {
        output(command, args) {
          calls.push(`${command} ${args.join(' ')}`);
          if (args[0] === 'rev-parse') return Buffer.from(`${'a'.repeat(40)}\n`);
          return Buffer.from(completeAdapterSource());
        },
        run(command, args, cwd) {
          const rendered = recordedCommand(command, args);
          calls.push(rendered);
          if (failure === 'fetch' && rendered === 'git fetch origin channels')
            throw new Error('synthetic fetch failure');
          if (cwd !== root) {
            if (failure === 'plan') throw new Error('synthetic plan failure');
            fs.writeFileSync(path.join(cwd, 'pnpm-lock.yaml'), 'planned: true\n');
            return;
          }
          if (rendered === 'pnpm install --frozen-lockfile') {
            const parsed = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
              dependencies?: Record<string, string>;
            };
            if (parsed.dependencies?.qrcode) {
              installDependencyFiles(root);
              fs.mkdirSync(partialDependency, { recursive: true });
              if (failure === 'dependency' && firstDependencyInstall) {
                firstDependencyInstall = false;
                throw new Error('synthetic dependency failure');
              }
            } else {
              removeDependencyFiles(root);
              fs.rmSync(partialDependency, { recursive: true, force: true });
            }
          }
        },
      };

      expect(() => performProtectedWhatsAppInstall(root, failing, new Date(), () => undefined)).toThrow(
        failure === 'dependency' ? /rolled back/ : /synthetic/,
      );
      for (const [file, contents] of originals) {
        expect(fs.readFileSync(path.join(root, file))).toEqual(contents);
      }
      expect(fs.existsSync(path.join(root, 'src/core/channels/whatsapp.ts'))).toBe(false);
      expect(fs.existsSync(partialDependency)).toBe(false);
      if (failure === 'dependency') {
        expect(calls.filter((call) => call === 'pnpm install --frozen-lockfile')).toHaveLength(2);
        expect(calls).toContain('pnpm run build');
      } else {
        expect(calls).not.toContain('pnpm install --frozen-lockfile');
      }
    },
  );
});
