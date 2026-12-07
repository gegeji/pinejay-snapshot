import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CHRONICLE_DB_PATH, DATA_DIR, GROUPS_DIR } from '../config.js';
import { installDataDir } from './install-paths.js';
import { readStorageRootsConfig, writeStorageRootsConfig } from './roots-config.js';
import { storageRoots } from './roots.js';
import {
  TEST_STORAGE_SANDBOX_ENV,
  assertNotAccountDeclaration,
  assertTestStorageRoots,
  testRunner,
  TestStorageIsolationError,
} from './test-guard.js';

const fixtures: string[] = [];

function fixtureDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'test-guard-')));
  fixtures.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of fixtures.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('test storage sandbox', () => {
  it('resolves the runtime roots inside a temporary directory, not the account home', () => {
    const tmp = fs.realpathSync(os.tmpdir());
    const accountHome = os.userInfo().homedir;
    for (const root of [DATA_DIR, GROUPS_DIR, storageRoots().configRoot, storageRoots().cacheRoot]) {
      expect(root.startsWith(tmp + path.sep)).toBe(true);
      expect(root.startsWith(accountHome + path.sep)).toBe(false);
    }
    expect(process.env.HOME).not.toBe(accountHome);
    expect(installDataDir(process.cwd())).toBe(DATA_DIR);
  });

  it('keeps the installed databases under the sandbox state root', () => {
    for (const db of [CHRONICLE_DB_PATH, path.resolve(DATA_DIR, 'feed.db')]) {
      expect(db.startsWith(DATA_DIR + path.sep)).toBe(true);
    }
  });

  it('gives each test file a declaration that names this checkout', () => {
    const declared = readStorageRootsConfig();
    expect(declared?.codeRoot).toBe(process.cwd());
    expect(declared?.stateRoot).toBe(DATA_DIR);
  });
});

describe('testRunner', () => {
  it('recognises vitest, bun test and NODE_ENV=test, and nothing else', () => {
    expect(testRunner({ env: { VITEST: 'true' } })).toBe('vitest');
    expect(testRunner({ env: { NODE_ENV: 'test' }, bun: true })).toBe('bun-test');
    expect(testRunner({ env: { NODE_ENV: 'test' }, bun: false })).toBe('node-env-test');
    expect(testRunner({ env: { NODE_ENV: 'production' }, bun: false })).toBeNull();
    expect(testRunner({ env: {}, bun: true })).toBeNull();
  });
});

describe('assertNotAccountDeclaration', () => {
  it("refuses the account's current and legacy declarations under a test runner", () => {
    const home = fixtureDir();
    for (const dir of ['pinejay', 'nanoclaw']) {
      const file = path.join(home, '.config', dir, 'storage-roots.json');
      expect(() => assertNotAccountDeclaration(file, { env: { VITEST: 'true' }, accountHome: home })).toThrow(
        TestStorageIsolationError,
      );
      expect(() =>
        assertNotAccountDeclaration(file, { env: { NODE_ENV: 'test' }, bun: false, accountHome: home }),
      ).toThrow(TestStorageIsolationError);
    }
  });

  it('allows the same file outside a test runner, so Host startup is unchanged', () => {
    const home = fixtureDir();
    const file = path.join(home, '.config', 'pinejay', 'storage-roots.json');
    expect(() => assertNotAccountDeclaration(file, { env: {}, bun: false, accountHome: home })).not.toThrow();
  });

  it('allows a fixture declaration in another home', () => {
    const home = fixtureDir();
    const other = fixtureDir();
    const file = path.join(other, '.config', 'pinejay', 'storage-roots.json');
    expect(() => assertNotAccountDeclaration(file, { env: { VITEST: 'true' }, accountHome: home })).not.toThrow();
  });

  it('stops readStorageRootsConfig before it reads the account declaration', () => {
    const accountHome = os.userInfo().homedir;
    expect(() => readStorageRootsConfig(accountHome)).toThrow(TestStorageIsolationError);
  });

  it('still reads a fixture declaration passed explicitly', () => {
    const home = fixtureDir();
    const roots = fixtureDir();
    writeStorageRootsConfig(
      {
        formatVersion: 1,
        installId: '11111111-1111-4111-8111-111111111111',
        codeRoot: path.join(roots, 'code'),
        configRoot: path.join(roots, 'config'),
        stateRoot: path.join(roots, 'state'),
        workspaceRoot: path.join(roots, 'workspaces'),
        cacheRoot: path.join(roots, 'cache'),
      },
      home,
    );
    expect(readStorageRootsConfig(home)?.stateRoot).toBe(path.join(roots, 'state'));
  });
});

describe('assertTestStorageRoots', () => {
  const runners = [{ env: { VITEST: 'true' } }, { env: { NODE_ENV: 'test' }, bun: true }];

  it('refuses a root outside the sandbox under vitest and bun test, even inside the temp directory', () => {
    const sandbox = fixtureDir();
    const checkout = fixtureDir();
    const roots = { stateRoot: path.join(checkout, 'data'), workspaceRoot: path.join(sandbox, 'workspaces') };
    for (const { env, bun } of runners) {
      expect(() =>
        assertTestStorageRoots(roots, 'storageRoots()', { env: { ...env, [TEST_STORAGE_SANDBOX_ENV]: sandbox }, bun }),
      ).toThrow(new RegExp(`stateRoot=${path.join(checkout, 'data')}`));
    }
  });

  it('refuses any root when no sandbox was set up', () => {
    const sandbox = fixtureDir();
    for (const { env, bun } of runners) {
      expect(() =>
        assertTestStorageRoots({ stateRoot: path.join(sandbox, 'state') }, 'storageRoots()', { env, bun }),
      ).toThrow(/without a test storage sandbox/);
    }
  });

  it('accepts roots inside the sandbox, including ones not created yet', () => {
    const sandbox = fixtureDir();
    const roots = { stateRoot: path.join(sandbox, 'a', 'state'), workspaceRoot: path.join(sandbox, 'workspaces') };
    expect(() =>
      assertTestStorageRoots(roots, 'storageRoots()', { env: { VITEST: 'true', [TEST_STORAGE_SANDBOX_ENV]: sandbox } }),
    ).not.toThrow();
  });

  it('does not check roots outside vitest and bun test', () => {
    const roots = { stateRoot: '/srv/installation/state' };
    for (const context of [
      { env: {}, bun: false },
      { env: { NODE_ENV: 'test' }, bun: false },
    ]) {
      expect(() => assertTestStorageRoots(roots, 'storageRoots()', context)).not.toThrow();
    }
  });

  it('is set up for this test file', () => {
    const sandbox = process.env[TEST_STORAGE_SANDBOX_ENV];
    expect(sandbox).toBeTruthy();
    expect(DATA_DIR.startsWith(sandbox! + path.sep)).toBe(true);
  });
});
