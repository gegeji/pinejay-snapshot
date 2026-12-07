import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isCanonicalInstallId, readRequiredInstallId } from '../src/shared/installation/install-id.js';
import {
  readStorageRootsConfig,
  storageRootsPath,
  storageRootsPreviousPath,
} from '../src/shared/storage/roots-config.js';
import { loadStorageRoots } from '../src/shared/storage/roots.js';
import { initializeStorage } from './storage.js';

let base: string;
let home: string;
let codeRoot: string;
let dataRoot: string;

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pinejay-fresh-storage-')));
  home = path.join(base, 'home');
  codeRoot = path.join(base, 'code');
  dataRoot = path.join(base, 'installation');
  fs.mkdirSync(home);
  fs.mkdirSync(codeRoot);
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

const options = () => ({ home, codeRoot, env: {} });

describe('fresh installation storage', () => {
  it('declares external roots with the same UUID as the state identity and keeps permissions private', () => {
    const declared = initializeStorage(dataRoot, options());
    expect(readStorageRootsConfig(home)).toEqual(declared);
    expect(isCanonicalInstallId(declared.installId)).toBe(true);
    expect(readRequiredInstallId(path.join(dataRoot, 'state/install-id'))).toBe(declared.installId);
    const resolved = loadStorageRoots({ codeRoot, home, env: {} });
    expect(resolved.configRoot).toBe(path.join(dataRoot, 'config'));
    expect(
      loadStorageRoots({ codeRoot, home, env: { NANOCLAW_CONFIG_ROOT: path.join(base, 'override') } }).configRoot,
    ).toBe(path.join(base, 'override'));
    expect(resolved.stateRoot).toBe(path.join(dataRoot, 'state'));
    expect(fs.statSync(storageRootsPath(home)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(dataRoot, 'state')).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(codeRoot)).toEqual([]);
  });

  it('refuses another declaration without rewriting the owner, identity, permissions or backup', () => {
    initializeStorage(dataRoot, options());
    const declaration = fs.readFileSync(storageRootsPath(home));
    const identity = fs.readFileSync(path.join(dataRoot, 'state/install-id'));
    fs.chmodSync(path.join(dataRoot, 'state'), 0o750);
    expect(() => initializeStorage(path.join(base, 'other'), options())).toThrow(/already declared/);
    expect(fs.readFileSync(storageRootsPath(home))).toEqual(declaration);
    expect(fs.readFileSync(path.join(dataRoot, 'state/install-id'))).toEqual(identity);
    expect(fs.statSync(path.join(dataRoot, 'state')).mode & 0o777).toBe(0o750);
    expect(fs.existsSync(storageRootsPreviousPath(home))).toBe(false);
    expect(fs.existsSync(path.join(base, 'other'))).toBe(false);
  });

  it('refuses old target or checkout data before creating any declaration', () => {
    fs.mkdirSync(dataRoot);
    fs.writeFileSync(path.join(dataRoot, 'old-database'), 'preserve me');
    expect(() => initializeStorage(dataRoot, options())).toThrow(/new or empty/);
    expect(fs.readdirSync(dataRoot)).toEqual(['old-database']);
    fs.mkdirSync(path.join(codeRoot, 'data'));
    fs.writeFileSync(path.join(codeRoot, 'data/install-id'), 'old identity');
    expect(() => initializeStorage(path.join(base, 'new-root'), options())).toThrow(/runtime data/);
    expect(fs.existsSync(storageRootsPath(home))).toBe(false);
    expect(fs.existsSync(path.join(base, 'new-root'))).toBe(false);
    expect(fs.readFileSync(path.join(codeRoot, 'data/install-id'), 'utf8')).toBe('old identity');
  });

  it('refuses roots within the checkout, enclosing it or linked to it', () => {
    expect(() => initializeStorage(path.join(codeRoot, 'private'), options())).toThrow(/separate/);
    expect(() => initializeStorage(base, options())).toThrow();
    fs.symlinkSync(codeRoot, path.join(base, 'linked-checkout'));
    expect(() => initializeStorage(path.join(base, 'linked-checkout/data'), options())).toThrow(/inside/);
    expect(fs.readdirSync(codeRoot)).toEqual([]);
    expect(fs.existsSync(storageRootsPath(home))).toBe(false);
  });

  it('runs the public storage CLI with only HOME isolation, then resolves actual credential paths from its declaration', () => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
    for (const key of Object.keys(env)) if (key.startsWith('NANOCLAW_')) delete env[key];
    const repository = path.resolve(import.meta.dirname, '..');
    const tsx = path.join(repository, 'node_modules/tsx/dist/cli.mjs');
    execFileSync(
      process.execPath,
      [tsx, path.join(repository, 'setup/index.ts'), '--step', 'storage', '--data-root', dataRoot],
      {
        cwd: codeRoot,
        env,
      },
    );
    const output = execFileSync(
      process.execPath,
      [
        tsx,
        '-e',
        `import { defaultEnvFile } from ${JSON.stringify(path.join(repository, 'src/shared/env.ts'))}; console.log(defaultEnvFile());`,
      ],
      { cwd: codeRoot, env, encoding: 'utf8' },
    );
    expect(output.trim()).toBe(path.join(dataRoot, 'config/credentials.env'));
    expect(fs.readdirSync(codeRoot)).toEqual([]);
  });
});
