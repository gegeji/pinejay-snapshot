import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { spawnSync } from 'node:child_process';

import {
  activateDesiredSettings,
  getActiveSettings,
  writeDesiredSettings,
} from '../../src/shared/config-store/installation-config-revisions.js';
import { closeDb, initDb } from '../../src/shared/db/connection.js';
import { runMigrations } from '../../src/shared/db/migrations/index.js';
import {
  checkoutsServed,
  readStorageRootsConfig,
  writeStorageRootsConfig,
} from '../../src/shared/storage/roots-config.js';
import {
  cloneTree,
  rebuildRehearsal,
  releaseRehearsalCheckout,
  type RehearsalRebuildOptions,
} from './rehearsal-rebuild.js';

const PULLED_AT = '2026-09-26T11:08:44Z';

let home: string;
let codeRoot: string;
let base: string;
let backup: string;
let commands: string[];

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function registry(file: string, bound: boolean, marker: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE work_metadata (key TEXT PRIMARY KEY, value TEXT)');
  if (bound) db.prepare("INSERT INTO work_metadata VALUES ('work-authority', 'oracle')").run();
  db.prepare("INSERT INTO work_metadata VALUES ('marker', ?)").run(marker);
  db.close();
}

function marker(file: string): string {
  const db = new Database(file, { readonly: true });
  try {
    return (db.prepare("SELECT value FROM work_metadata WHERE key = 'marker'").get() as { value: string }).value;
  } finally {
    db.close();
  }
}

function options(overrides: Partial<RehearsalRebuildOptions> = {}): RehearsalRebuildOptions {
  return {
    home,
    codeRoot,
    offline: true,
    noStart: false,
    run: (command, args, cwd) =>
      commands.push(
        `${fs.realpathSync(cwd) === fs.realpathSync(codeRoot) ? 'code' : path.basename(cwd)}: ${[command, ...args].join(' ')}`,
      ),
    hostProcessRunning: () => false,
    verificationCheckout: false,
    probeMachineSetting: () => undefined,
    log: () => {},
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubEnv('NANOCLAW_BACKUP_DIR', undefined);
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'rehearsal-rebuild-'));
  codeRoot = path.join(home, 'code');
  write(path.join(codeRoot, 'stop.sh'), '');
  base = path.join(home, '.nanoclaw-rehearsal');
  backup = path.join(home, 'Backups', 'nanoclaw-oracle', 'current', 'nanoclaw');
  commands = [];

  fs.mkdirSync(path.join(backup, 'state'), { recursive: true });
  const central = new Database(path.join(backup, 'state', 'v2.db'));
  central.exec('CREATE TABLE central (id INTEGER)');
  central.close();
  write(path.join(backup, 'state', 'install-id'), '718112d3-78ab-4f5e-8d1a-138d2f5615f0\n');
  write(path.join(backup, 'state', 'started-containers.json'), '[]');
  registry(path.join(backup, 'state', 'development.sqlite'), false, 'oracle-authority');
  write(path.join(backup, 'workspaces', 'chronicle_compiler', 'RECORDING.md'), 'record with named fields');
  write(path.join(backup, 'workspaces', 'qa2_agent', 'CLAUDE.md'), 'qa2');
  write(path.join(backup, 'config.git', 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(backup, 'knowledge-base', 'README.md'), 'kb');
  const backups = path.join(home, 'Backups', 'nanoclaw-oracle');
  write(path.join(backups, '.run', 'last-success'), `${PULLED_AT}\n`);
  write(path.join(backups, 'receipts', `${PULLED_AT}.json`), JSON.stringify({ ok: true, finishedAt: PULLED_AT }));

  registry(path.join(base, 'state', 'development.sqlite'), true, 'mac-registry');
  write(path.join(base, 'state', 'codex-auth', 'auth.json'), 'rehearsal-login');
  writeStorageRootsConfig(
    {
      formatVersion: 1,
      installId: '718112d3-78ab-4f5e-8d1a-138d2f5615f0',
      codeRoot,
      configRoot: path.join(base, 'config'),
      stateRoot: path.join(base, 'state'),
      workspaceRoot: path.join(base, 'workspaces'),
      cacheRoot: path.join(base, 'cache'),
      mode: 'rehearsal',
    },
    home,
  );
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

// cp -c is the APFS clone flag of macOS cp; the rehearsal only exists on a Mac.
describe.skipIf(process.platform !== 'darwin')('rehearsal rebuild', () => {
  it('rebuilds a Pinejay rehearsal in place from a renamed backup, preserving its current credentials', async () => {
    const current = readStorageRootsConfig(home)!;
    const next = path.join(home, '.pinejay-rehearsal');
    fs.renameSync(base, next);
    base = next;
    const { configHash: _hash, ...body } = current;
    writeStorageRootsConfig(
      {
        ...body,
        configRoot: path.join(base, 'config'),
        stateRoot: path.join(base, 'state'),
        workspaceRoot: path.join(base, 'workspaces'),
        cacheRoot: path.join(base, 'cache'),
      },
      home,
    );
    fs.renameSync(path.join(home, 'Backups', 'nanoclaw-oracle'), path.join(home, 'Backups', 'pinejay-oracle'));
    write(
      path.join(base, 'config', 'credentials.env'),
      'OPENAI_API_KEY=synthetic-current\nTELEGRAM_BOT_TOKEN=synthetic-forbidden\n',
    );
    await rebuildRehearsal(options({ noStart: true }));
    expectRebuilt();
    expect(readStorageRootsConfig(home)?.stateRoot).toBe(path.join(base, 'state'));
    expect(fs.existsSync(path.join(home, '.nanoclaw-rehearsal'))).toBe(false);
    expect(fs.readFileSync(path.join(base, 'config', 'credentials.env'), 'utf8')).toBe(
      'OPENAI_API_KEY=synthetic-current\n',
    );
  });

  it('refuses ambiguous backup homes unless the existing override explicitly selects one', async () => {
    fs.mkdirSync(path.join(home, 'Backups', 'pinejay-oracle'));
    await expect(rebuildRehearsal(options())).rejects.toThrow(/Both Pinejay and NanoClaw/);
    expect(commands).toEqual([]);
    expect(marker(path.join(base, 'state', 'development.sqlite'))).toBe('mac-registry');
    vi.stubEnv('NANOCLAW_BACKUP_DIR', path.join(home, 'Backups', 'nanoclaw-oracle'));
    await rebuildRehearsal(options({ noStart: true }));
    expectRebuilt();
  });

  it('rejects mixed rehearsal roots before invoking commands or touching the registry', async () => {
    const { configHash: _hash, ...body } = readStorageRootsConfig(home)!;
    writeStorageRootsConfig({ ...body, stateRoot: path.join(home, '.pinejay-rehearsal', 'state') }, home);
    await expect(rebuildRehearsal(options({ offline: false }))).rejects.toThrow(/stateRoot/);
    expect(commands).toEqual([]);
    expect(marker(path.join(base, 'state', 'development.sqlite'))).toBe('mac-registry');
  });

  it('counts dangling backup entries as conflicting, matching the pull script', async () => {
    fs.symlinkSync(path.join(home, 'missing-backup'), path.join(home, 'Backups', 'pinejay-oracle'));
    await expect(rebuildRehearsal(options({ offline: false }))).rejects.toThrow(/Both Pinejay and NanoClaw/);
    expect(commands).toEqual([]);
  });
  it('clones a directory whose target already exists without nesting it', () => {
    const target = path.join(base, 'workspaces');
    write(path.join(target, 'chronicle_web_agent', 'stray.txt'), 'written by a concurrent run');
    cloneTree(base, path.join(backup, 'workspaces'), target);
    expect(fs.readdirSync(target).sort()).toEqual(['chronicle_compiler', 'qa2_agent']);
    expect(fs.readFileSync(path.join(target, 'chronicle_compiler', 'RECORDING.md'), 'utf8')).toBe(
      'record with named fields',
    );
  });

  it('lays out workspaces/<group> even when the workspace root is recreated mid-rebuild', async () => {
    await rebuildRehearsal(
      options({
        afterStep: (step) => {
          if (step === 'removed-old')
            fs.mkdirSync(path.join(base, 'workspaces', 'chronicle_web_agent'), { recursive: true });
        },
      }),
    );
    const workspaces = path.join(base, 'workspaces');
    expect(fs.readdirSync(workspaces).sort()).toEqual(fs.readdirSync(path.join(backup, 'workspaces')).sort());
    expect(fs.existsSync(path.join(workspaces, 'workspaces'))).toBe(false);
    expect(fs.readFileSync(path.join(workspaces, 'chronicle_compiler', 'RECORDING.md'), 'utf8')).toBe(
      'record with named fields',
    );
    expect(marker(path.join(base, 'state', 'development.sqlite'))).toBe('mac-registry');
    expect(fs.readFileSync(path.join(base, 'state', 'codex-auth', 'auth.json'), 'utf8')).toBe('rehearsal-login');
    expect(fs.existsSync(path.join(base, 'state', 'started-containers.json'))).toBe(false);
    expect(readStorageRootsConfig(home)?.mode).toBe('rehearsal');
    expect(commands).toEqual(['code: bash stop.sh', 'code: pnpm run build', 'code: bash start.sh']);
  });

  it("rewrites the restored browser path with the Mac's own from its credentials", async () => {
    const central = path.join(backup, 'state', 'v2.db');
    fs.rmSync(central);
    runMigrations(initDb(central));
    const { revision } = writeDesiredSettings({
      settings: { NANOCLAW_CHROMIUM_PATH: '/data/linux/chrome-headless-shell' },
      actor: 'test',
      source: 'test',
      operationId: 'server',
      expectedDesiredRevisionId: null,
    });
    activateDesiredSettings({ expectedDesiredRevisionId: revision.id, operationId: 'server' });
    closeDb();
    const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    write(path.join(base, 'config', 'credentials.env'), `NANOCLAW_CHROMIUM_PATH=${chrome}\nTELEGRAM_BOT_TOKEN=x\n`);

    await rebuildRehearsal(options({ noStart: true }));

    initDb(path.join(base, 'state', 'v2.db'));
    try {
      expect(getActiveSettings()?.NANOCLAW_CHROMIUM_PATH).toBe(chrome);
    } finally {
      closeDb();
    }
    initDb(central, { readonly: true });
    try {
      expect(getActiveSettings()?.NANOCLAW_CHROMIUM_PATH).toBe('/data/linux/chrome-headless-shell');
    } finally {
      closeDb();
    }
  });

  function expectRebuilt(login = 'rehearsal-login'): void {
    const state = path.join(base, 'state');
    expect(marker(path.join(state, 'development.sqlite'))).toBe('mac-registry');
    expect(fs.readFileSync(path.join(state, 'codex-auth', 'auth.json'), 'utf8')).toBe(login);
    expect(fs.readFileSync(path.join(state, 'install-id'), 'utf8')).toContain('718112d3');
    expect(fs.readdirSync(path.join(base, 'workspaces')).sort()).toEqual(['chronicle_compiler', 'qa2_agent']);
    expect(fs.readdirSync(base).filter((name) => name.includes('.keep'))).toEqual([]);
  }

  async function stepNames(): Promise<string[]> {
    const names: string[] = [];
    await rebuildRehearsal(options({ afterStep: (step) => names.push(step) }));
    return names;
  }

  it(
    'reruns cleanly after a failure at any step and keeps the registry and the Codex login',
    { timeout: 30_000 },
    async () => {
      const steps = await stepNames();
      expect(steps).toContain('removed state');
      expect(steps).toContain('placed-codex-auth');
      for (const failing of steps) {
        await expect(
          rebuildRehearsal(
            options({
              afterStep: (step) => {
                if (step === failing) throw new Error(`injected failure at ${step}`);
              },
            }),
          ),
        ).rejects.toThrow(`injected failure at ${failing}`);
        await rebuildRehearsal(options());
        expectRebuilt();
      }
    },
  );

  it('survives failing at every step in turn before a run completes', async () => {
    const steps = await stepNames();
    for (const failing of steps) {
      await expect(
        rebuildRehearsal(
          options({
            afterStep: (step) => {
              if (step === failing) throw new Error('injected');
            },
          }),
        ),
      ).rejects.toThrow('injected');
    }
    await rebuildRehearsal(options());
    expectRebuilt();
  });

  it('keeps a login made after a failed rebuild and sets the older kept one aside', async () => {
    await expect(
      rebuildRehearsal(
        options({
          afterStep: (step) => {
            if (step === 'removed state') throw new Error('injected');
          },
        }),
      ),
    ).rejects.toThrow('injected');
    write(path.join(base, 'state', 'codex-auth', 'auth.json'), 'fresh-login');
    await rebuildRehearsal(options());
    const state = path.join(base, 'state');
    expect(fs.readFileSync(path.join(state, 'codex-auth', 'auth.json'), 'utf8')).toBe('fresh-login');
    const superseded = fs.readdirSync(base).filter((name) => name.startsWith('codex-auth.keep.superseded-'));
    expect(superseded).toHaveLength(1);
    expect(fs.readFileSync(path.join(base, superseded[0], 'auth.json'), 'utf8')).toBe('rehearsal-login');
  });

  it("refuses when neither the state root nor a kept file holds this Mac's registry", async () => {
    fs.rmSync(path.join(base, 'state', 'development.sqlite'));
    registry(path.join(base, 'state', 'development.sqlite'), false, 'oracle-authority');
    await expect(rebuildRehearsal(options())).rejects.toThrow(/refusing to replace the state root/);
    expect(fs.readFileSync(path.join(base, 'state', 'codex-auth', 'auth.json'), 'utf8')).toBe('rehearsal-login');
  });

  describe('from a verification checkout', () => {
    let verification: string;

    beforeEach(async () => {
      await rebuildRehearsal(options());
      commands = [];
      verification = path.join(home, 'nanoclaw-verification-abc');
      write(path.join(verification, 'stop.sh'), '');
    });

    it('refuses another checkout unless asked, leaving the declaration unchanged', async () => {
      const before = readStorageRootsConfig(home);
      await expect(rebuildRehearsal(options({ codeRoot: verification }))).rejects.toThrow(/--verification-checkout/);
      expect(readStorageRootsConfig(home)).toEqual(before);
      expect(commands).toEqual([]);
    });

    it('runs the Host from that checkout while codeRoot stays canonical, and --release restores the declaration', async () => {
      const canonicalDeclaration = readStorageRootsConfig(home);
      await rebuildRehearsal(options({ codeRoot: verification, verificationCheckout: true }));
      const declared = readStorageRootsConfig(home)!;
      // os.tmpdir() is under /var, a symlink to /private/var on macOS: the
      // checkout is recorded by its real path, as the lifecycle scripts see it.
      expect(declared).toMatchObject({ codeRoot, rehearsalCheckout: fs.realpathSync(verification), mode: 'rehearsal' });
      expect(declared.installId).toBe(canonicalDeclaration!.installId);
      expect(checkoutsServed(declared)).toEqual([fs.realpathSync(codeRoot), fs.realpathSync(verification)]);
      expect(commands).toEqual([
        'code: bash stop.sh',
        'nanoclaw-verification-abc: pnpm run build',
        'nanoclaw-verification-abc: bash start.sh',
      ]);
      expectRebuilt();

      commands = [];
      releaseRehearsalCheckout(options());
      expect(commands).toEqual(['nanoclaw-verification-abc: bash stop.sh']);
      expect(readStorageRootsConfig(home)).toEqual(canonicalDeclaration);
    });

    it('a canonical rebuild stops the verification Host and drops the checkout from the declaration', async () => {
      await rebuildRehearsal(options({ codeRoot: verification, verificationCheckout: true }));
      commands = [];
      await rebuildRehearsal(options());
      expect(commands[0]).toBe('nanoclaw-verification-abc: bash stop.sh');
      expect(readStorageRootsConfig(home)?.rehearsalCheckout).toBeUndefined();
    });

    it('does not release while the verification Host survives a failed stop', async () => {
      await rebuildRehearsal(options({ codeRoot: verification, verificationCheckout: true }));
      const declared = readStorageRootsConfig(home);
      expect(() =>
        releaseRehearsalCheckout(
          options({
            run: () => {
              throw new Error('stop.sh failed');
            },
            hostProcessRunning: (checkout) => checkout === fs.realpathSync(verification),
          }),
        ),
      ).toThrow('stop.sh failed');
      expect(readStorageRootsConfig(home)).toEqual(declared);
    });

    it('runs a checkout reached through a symlink from its real path', async () => {
      const link = path.join(home, 'link-to-verification');
      fs.symlinkSync(verification, link);
      const cwds: string[] = [];
      await rebuildRehearsal(
        options({ codeRoot: link, verificationCheckout: true, run: (_command, _args, cwd) => cwds.push(cwd) }),
      );
      const real = fs.realpathSync(verification);
      expect(readStorageRootsConfig(home)?.rehearsalCheckout).toBe(real);
      expect(cwds.slice(1)).toEqual([real, real]);
    });

    it('lets the verification checkout lifecycle scripts resolve the rehearsal state root', async () => {
      await rebuildRehearsal(options({ codeRoot: verification, verificationCheckout: true }));
      const stateRootOf = (checkout: string) =>
        spawnSync(
          'sh',
          ['-c', `. "${path.resolve('scripts/lib/state-root.sh')}"; nanoclaw_state_root "$1"`, 'sh', checkout],
          {
            env: { ...process.env, HOME: home },
            encoding: 'utf8',
          },
        ).stdout.trim();
      expect(stateRootOf(verification)).toBe(path.join(base, 'state'));
      expect(stateRootOf(codeRoot)).toBe(path.join(base, 'state'));
      const unrelated = path.join(home, 'elsewhere');
      expect(stateRootOf(unrelated)).toBe(path.join(unrelated, 'data'));
    });
  });
});
