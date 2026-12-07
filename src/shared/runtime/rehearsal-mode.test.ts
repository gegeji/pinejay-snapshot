import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { getMyKnowledgeBasePath } from '../config.js';
import { defaultEnvFile } from '../env.js';
import { publishTelegraphPage } from '../../extensions/feeds/telegraph.js';
import { computeConfigHash, readStorageRootsConfig, type StorageRootsConfig } from '../storage/roots-config.js';
import { deployCheck } from '../workflow/commands.js';
import {
  _testOnly_setRehearsalRoots,
  isRehearsalMode,
  rehearsalConfigRoot,
  rehearsalBasePath,
  rehearsalStartupRefusals,
  unmarkedRehearsalRefusal,
} from './rehearsal-mode.js';

const HOME = '/Users/tester';
const BASE = path.join(HOME, '.nanoclaw-rehearsal');
const roots = {
  configRoot: path.join(BASE, 'config'),
  stateRoot: path.join(BASE, 'state'),
  workspaceRoot: path.join(BASE, 'workspaces'),
  cacheRoot: path.join(BASE, 'cache'),
};

function declaration(mode?: 'rehearsal'): StorageRootsConfig {
  const body = {
    formatVersion: 1,
    installId: '718112d3-78ab-4f5e-8d1a-138d2f5615f0',
    codeRoot: '/repo',
    ...roots,
    ...(mode ? { mode } : {}),
  };
  return { ...body, configHash: computeConfigHash(body) };
}

afterEach(() => _testOnly_setRehearsalRoots(null));

describe('rehearsalStartupRefusals', () => {
  it('accepts the new Pinejay roots but rejects roots split between the two installations', () => {
    const current = Object.fromEntries(
      Object.entries(roots).map(([key, value]) => [key, value.replace('.nanoclaw-rehearsal', '.pinejay-rehearsal')]),
    ) as typeof roots;
    expect(rehearsalStartupRefusals({ roots: current, home: HOME, envFileKeys: {}, processEnv: {} })).toEqual([]);
    expect(
      rehearsalStartupRefusals({
        roots: { ...current, stateRoot: roots.stateRoot },
        home: HOME,
        envFileKeys: {},
        processEnv: {},
      }),
    ).toEqual([expect.stringContaining('stateRoot')]);
  });

  it('rejects an escaping symlink even when its final child does not exist', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pinejay-rehearsal-links-'));
    try {
      const base = path.join(home, '.pinejay-rehearsal');
      const data = {
        configRoot: path.join(base, 'config'),
        stateRoot: path.join(base, 'state'),
        workspaceRoot: path.join(base, 'workspaces'),
        cacheRoot: path.join(base, 'cache'),
      };
      fs.mkdirSync(base);
      fs.mkdirSync(path.join(home, 'outside'));
      fs.symlinkSync(path.join(home, 'outside'), data.stateRoot);
      expect(() => rehearsalBasePath({ ...data, stateRoot: path.join(data.stateRoot, 'missing-child') }, home)).toThrow(
        /stateRoot/,
      );
      fs.unlinkSync(data.stateRoot);
      fs.symlinkSync(path.join(home, 'missing-outside'), data.stateRoot);
      expect(() => rehearsalBasePath(data, home)).toThrow(/stateRoot/);
      fs.unlinkSync(data.stateRoot);
      expect(rehearsalBasePath(data, home)).toBe(base);
      fs.rmSync(base, { recursive: true });
      fs.symlinkSync(path.join(home, 'outside'), base);
      expect(() => rehearsalBasePath(data, home)).toThrow(/redirects/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  it('accepts a clean rehearsal', () => {
    expect(
      rehearsalStartupRefusals({ roots, envFileKeys: { OPENAI_API_KEY: 'x' }, processEnv: {}, home: HOME }),
    ).toEqual([]);
  });

  it('accepts the whole storage-roots declaration, whose other fields are not paths', () => {
    expect(
      rehearsalStartupRefusals({ roots: declaration('rehearsal'), envFileKeys: {}, processEnv: {}, home: HOME }),
    ).toEqual([]);
  });

  it('refuses roots outside the rehearsal directory', () => {
    const refusals = rehearsalStartupRefusals({
      roots: { ...roots, stateRoot: path.join(HOME, '.nanoclaw', 'state') },
      envFileKeys: {},
      processEnv: {},
      home: HOME,
    });
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toContain('stateRoot');
  });

  it('refuses channel, nmem and public keys from either source', () => {
    const refusals = rehearsalStartupRefusals({
      roots,
      envFileKeys: { TELEGRAM_BOT_TOKEN: 't', QWEATHER_KEY_ID: 'q' },
      processEnv: { NMEM_API_URL: 'https://mem', WIDGET_PUBLIC_URL: '' },
      home: HOME,
    });
    expect(refusals).toEqual([
      'credentials file carries TELEGRAM_BOT_TOKEN',
      'credentials file carries QWEATHER_KEY_ID',
      'process environment carries NMEM_API_URL',
    ]);
  });

  it('refuses a config root override that points elsewhere', () => {
    const refusals = rehearsalStartupRefusals({
      roots,
      envFileKeys: {},
      processEnv: { NANOCLAW_CONFIG_ROOT: path.join(HOME, '.nanoclaw', 'config') },
      home: HOME,
    });
    expect(refusals[0]).toContain('NANOCLAW_CONFIG_ROOT');
  });
});

describe('rehearsal declaration', () => {
  it('reads the mode and config root from storage-roots', () => {
    _testOnly_setRehearsalRoots(declaration('rehearsal'));
    expect(isRehearsalMode()).toBe(true);
    expect(rehearsalConfigRoot()).toBe(roots.configRoot);
    expect(defaultEnvFile(HOME)).toBe(path.join(roots.configRoot, 'credentials.env'));
  });

  it('leaves a real installation alone', () => {
    _testOnly_setRehearsalRoots(declaration());
    expect(isRehearsalMode()).toBe(false);
    expect(rehearsalConfigRoot()).toBeNull();
  });

  it('rejects an unknown mode in storage-roots.json', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rehearsal-roots-'));
    const body = { ...declaration(), mode: 'staging' } as Record<string, unknown>;
    delete body.configHash;
    const file = path.join(home, '.config', 'nanoclaw', 'storage-roots.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...body, configHash: computeConfigHash(body as never) }));
    expect(() => readStorageRootsConfig(home)).toThrow(/unknown mode "staging"/);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('makes workflow deploy refuse', () => {
    const result = deployCheck({ cwd: process.cwd() }, { rehearsal: true });
    expect(result.severity).toBe('block');
    expect(result.reason).toContain('rehearsal');
  });
});

describe('rehearsal outlets', () => {
  it('points the knowledge base at the rehearsal copy, never the Mac repository', () => {
    _testOnly_setRehearsalRoots(declaration('rehearsal'));
    expect(getMyKnowledgeBasePath()).toBe(path.join(BASE, 'knowledge-base'));
  });

  it('publishes nothing to telegra.ph', async () => {
    _testOnly_setRehearsalRoots(declaration('rehearsal'));
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      throw new Error('network reached');
    }) as unknown as typeof fetch;
    const db = { prepare: () => ({ get: () => undefined, run: () => undefined }) } as never;
    await expect(publishTelegraphPage(db, { title: 't', authorName: 'a', nodes: [] }, fetchImpl)).resolves.toBeNull();
    expect(called).toBe(false);
  });

  it('refuses a panel bind override', () => {
    expect(
      rehearsalStartupRefusals({
        roots,
        envFileKeys: {},
        processEnv: { NANOCLAW_RUNTIME_BOARD_BIND_HOST: '0.0.0.0' },
        home: HOME,
      }),
    ).toEqual(['process environment carries NANOCLAW_RUNTIME_BOARD_BIND_HOST']);
  });
});

describe('unmarkedRehearsalRefusal', () => {
  it('refuses new Pinejay roots without a rehearsal mode marker', () => {
    const current = declaration();
    for (const key of ['configRoot', 'stateRoot', 'workspaceRoot', 'cacheRoot'] as const) {
      current[key] = current[key].replace('.nanoclaw-rehearsal', '.pinejay-rehearsal');
    }
    _testOnly_setRehearsalRoots(current);
    expect(unmarkedRehearsalRefusal(HOME)).toContain('without "mode": "rehearsal"');
  });
  it('refuses rehearsal roots declared without the mode', () => {
    _testOnly_setRehearsalRoots(declaration());
    expect(unmarkedRehearsalRefusal(HOME)).toContain('without "mode": "rehearsal"');
  });

  it('accepts a marked rehearsal and a normal installation', () => {
    _testOnly_setRehearsalRoots(declaration('rehearsal'));
    expect(unmarkedRehearsalRefusal(HOME)).toBeNull();
    const normal = { ...declaration(), stateRoot: path.join(HOME, '.nanoclaw', 'state') };
    for (const key of ['configRoot', 'workspaceRoot', 'cacheRoot'] as const) {
      normal[key] = path.join(HOME, '.nanoclaw', key);
    }
    _testOnly_setRehearsalRoots(normal);
    expect(unmarkedRehearsalRefusal(HOME)).toBeNull();
  });
});
