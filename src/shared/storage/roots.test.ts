import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { StorageRootError, defaultConfigRoot, loadStorageRoots, resolveStoragePath } from './roots.js';

const roots: string[] = [];

function tmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('loadStorageRoots', () => {
  it('accepts a config root that is a sibling of the checkout', () => {
    const base = tmp('nanoclaw-roots-');
    const codeRoot = path.join(base, 'checkout');
    const configRoot = path.join(base, 'config');
    fs.mkdirSync(codeRoot);
    fs.mkdirSync(configRoot);

    const result = loadStorageRoots({ codeRoot, configRoot });

    expect(result.codeRoot).toBe(codeRoot);
    expect(result.configRoot).toBe(configRoot);
    expect(Object.isFrozen(result)).toBe(true);
  });

  it('accepts a config root that does not exist yet', () => {
    const base = tmp('nanoclaw-roots-');
    const codeRoot = path.join(base, 'checkout');
    fs.mkdirSync(codeRoot);

    expect(() => loadStorageRoots({ codeRoot, configRoot: path.join(base, 'not-created-yet') })).not.toThrow();
  });

  it('rejects a config root inside the checkout', () => {
    const codeRoot = tmp('nanoclaw-roots-');

    expect(() => loadStorageRoots({ codeRoot, configRoot: path.join(codeRoot, 'config') })).toThrow(StorageRootError);
  });

  it('rejects a config root that equals the checkout', () => {
    const codeRoot = tmp('nanoclaw-roots-');

    expect(() => loadStorageRoots({ codeRoot, configRoot: codeRoot })).toThrow(StorageRootError);
  });

  it('rejects a config root that reaches the checkout through a symlink', () => {
    const base = tmp('nanoclaw-roots-');
    const codeRoot = path.join(base, 'checkout');
    fs.mkdirSync(path.join(codeRoot, 'config'), { recursive: true });
    const link = path.join(base, 'looks-external');
    fs.symlinkSync(path.join(codeRoot, 'config'), link);

    expect(() => loadStorageRoots({ codeRoot, configRoot: link })).toThrow(/inside/);
  });

  it('rejects a symlinked config root whose own parent is inside the checkout', () => {
    const base = tmp('nanoclaw-roots-');
    const codeRoot = path.join(base, 'checkout');
    fs.mkdirSync(path.join(codeRoot, 'nested'), { recursive: true });
    const link = path.join(base, 'external-parent');
    fs.symlinkSync(path.join(codeRoot, 'nested'), link);

    expect(() => loadStorageRoots({ codeRoot, configRoot: path.join(link, 'config') })).toThrow(/inside/);
  });

  it('rejects a checkout nested inside the config root', () => {
    const configRoot = tmp('nanoclaw-roots-');

    expect(() => loadStorageRoots({ codeRoot: path.join(configRoot, 'checkout'), configRoot })).toThrow(
      StorageRootError,
    );
  });

  it('reads the config root from the environment when not passed', () => {
    const base = tmp('nanoclaw-roots-');
    const codeRoot = path.join(base, 'checkout');
    const configRoot = path.join(base, 'from-env');
    fs.mkdirSync(codeRoot);

    const result = loadStorageRoots({ codeRoot, env: { NANOCLAW_CONFIG_ROOT: configRoot } as NodeJS.ProcessEnv });

    expect(result.configRoot).toBe(configRoot);
  });

  it('defaults the config root under the home directory', () => {
    expect(defaultConfigRoot('/home/someone')).toBe(
      path.join('/home/someone', process.platform === 'darwin' ? '.pinejay' : '.nanoclaw', 'config'),
    );
  });
});

describe('resolveStoragePath', () => {
  const roots = {
    codeRoot: '/srv/checkout',
    configRoot: '/srv/config',
    stateRoot: '/srv/state',
    workspaceRoot: '/srv/workspace',
    cacheRoot: '/srv/cache',
  };

  it('resolves against the named root', () => {
    expect(resolveStoragePath(roots, 'config', 'curation_rules.md')).toBe('/srv/config/curation_rules.md');
    expect(resolveStoragePath(roots, 'code', 'package.json')).toBe('/srv/checkout/package.json');
  });

  it('rejects an absolute input', () => {
    expect(() => resolveStoragePath(roots, 'config', '/etc/passwd')).toThrow(/relative path/);
  });

  it('rejects an escape through ..', () => {
    expect(() => resolveStoragePath(roots, 'config', '../checkout/src/index.ts')).toThrow(/escapes/);
  });

  it('allows a .. that stays inside the root', () => {
    expect(resolveStoragePath(roots, 'config', 'a/../b.md')).toBe('/srv/config/b.md');
  });
});
