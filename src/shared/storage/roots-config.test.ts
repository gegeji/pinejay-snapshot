import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  STORAGE_ROOTS_FORMAT_VERSION,
  StorageRootsConfigError,
  activationFloorRefusal,
  checkoutsServed,
  physicalPath,
  compareForkVersions,
  computeConfigHash,
  readStorageRootsConfig,
  storageActivationPath,
  storageConfigDir,
  storageCredentialPath,
  storageHomeDir,
  storageRootsPath,
  storageRootsPreviousPath,
  writeStorageRootsConfig,
} from './roots-config.js';

let home: string;

const base = () => ({
  formatVersion: STORAGE_ROOTS_FORMAT_VERSION,
  installId: 'install-1',
  codeRoot: '/srv/checkout',
  configRoot: '/srv/config',
  stateRoot: '/srv/state',
  workspaceRoot: '/srv/workspace',
  cacheRoot: '/srv/cache',
});

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-roots-config-'));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('roots configuration file', () => {
  it('creates a first declaration without overwriting or backing up an existing owner', () => {
    writeStorageRootsConfig(base(), home, { createOnly: true });
    const original = fs.readFileSync(storageRootsPath(home));
    expect(() =>
      writeStorageRootsConfig({ ...base(), stateRoot: '/other/state' }, home, { createOnly: true }),
    ).toThrow();
    expect(fs.readFileSync(storageRootsPath(home))).toEqual(original);
    expect(fs.existsSync(storageRootsPreviousPath(home))).toBe(false);
  });
  it('round-trips through write and read', () => {
    const written = writeStorageRootsConfig(base(), home);
    expect(readStorageRootsConfig(home)).toEqual(written);
  });

  it('reads as unconfigured when the file is absent', () => {
    expect(readStorageRootsConfig(home)).toBeNull();
  });

  it('refuses a file whose contents no longer match its hash', () => {
    writeStorageRootsConfig(base(), home);
    const file = storageRootsPath(home);
    const tampered = { ...(JSON.parse(fs.readFileSync(file, 'utf8')) as object), stateRoot: '/somewhere/else' };
    fs.writeFileSync(file, JSON.stringify(tampered));

    expect(() => readStorageRootsConfig(home)).toThrow(StorageRootsConfigError);
    expect(() => readStorageRootsConfig(home)).toThrow(/configHash does not match/);
  });

  it('hashes independently of key order and whitespace', () => {
    const a = base();
    const b = {
      cacheRoot: a.cacheRoot,
      workspaceRoot: a.workspaceRoot,
      stateRoot: a.stateRoot,
      configRoot: a.configRoot,
      codeRoot: a.codeRoot,
      installId: a.installId,
      formatVersion: a.formatVersion,
    };

    expect(computeConfigHash(a)).toBe(computeConfigHash(b));
  });

  it('rejects a future format version instead of guessing', () => {
    writeStorageRootsConfig(base(), home);
    const file = storageRootsPath(home);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    parsed.formatVersion = STORAGE_ROOTS_FORMAT_VERSION + 1;
    fs.writeFileSync(file, JSON.stringify(parsed));

    expect(() => readStorageRootsConfig(home)).toThrow(/formatVersion/);
  });

  it('rejects a file missing any root', () => {
    writeStorageRootsConfig(base(), home);
    const file = storageRootsPath(home);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    delete parsed.workspaceRoot;
    fs.writeFileSync(file, JSON.stringify(parsed));

    expect(() => readStorageRootsConfig(home)).toThrow(/workspaceRoot/);
  });

  it('keeps the previous file when rewriting', () => {
    writeStorageRootsConfig(base(), home);
    writeStorageRootsConfig({ ...base(), stateRoot: '/srv/state-2' }, home);

    const previous = JSON.parse(fs.readFileSync(storageRootsPreviousPath(home), 'utf8')) as { stateRoot: string };
    expect(previous.stateRoot).toBe('/srv/state');
    expect(readStorageRootsConfig(home)?.stateRoot).toBe('/srv/state-2');
  });

  it('leaves no partial file behind on success', () => {
    writeStorageRootsConfig(base(), home);
    const leftovers = fs.readdirSync(path.dirname(storageRootsPath(home))).filter((f) => f.includes('partial'));

    expect(leftovers).toEqual([]);
  });
});

describe('Mac installation naming', () => {
  function declarationFile(
    brand: string,
    content = JSON.stringify({ ...base(), configHash: computeConfigHash(base()) }),
  ) {
    const file = path.join(home, '.config', brand, 'storage-roots.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  }

  it('defaults a new Mac to Pinejay without creating directories, while Linux stays unchanged', () => {
    expect(storageConfigDir(home, 'darwin')).toBe(path.join(home, '.config', 'pinejay'));
    expect(storageHomeDir(home, 'darwin')).toBe(path.join(home, '.pinejay'));
    expect(readStorageRootsConfig(home, 'darwin')).toBeNull();
    expect(fs.readdirSync(home)).toEqual([]);
    declarationFile('pinejay');
    expect(storageConfigDir(home, 'linux')).toBe(path.join(home, '.config', 'nanoclaw'));
    expect(readStorageRootsConfig(home, 'linux')).toBeNull();
  });

  it.each(['pinejay', 'nanoclaw'])('reads a lone %s declaration and preserves its default naming', (brand) => {
    declarationFile(brand);
    expect(readStorageRootsConfig(home, 'darwin')?.installId).toBe('install-1');
    expect(storageConfigDir(home, 'darwin')).toBe(path.join(home, '.config', brand));
    expect(storageHomeDir(home, 'darwin')).toBe(path.join(home, `.${brand}`));
  });

  it('keeps non-Mac credential lookup independent of a storage declaration', () => {
    declarationFile('nanoclaw', 'broken declaration');
    expect(storageCredentialPath('work-authority-token', home, 'linux')).toBe(
      path.join(home, '.config', 'nanoclaw', 'work-authority-token'),
    );
    expect(() => storageCredentialPath('work-authority-token', home, 'darwin')).toThrow(StorageRootsConfigError);
  });

  it('rejects two declarations even when their contents agree', () => {
    declarationFile('pinejay');
    declarationFile('nanoclaw');
    expect(() => readStorageRootsConfig(home, 'darwin')).toThrow(/Both/);
    expect(() => storageCredentialPath('work-authority-token', home, 'darwin')).toThrow(/Both/);
  });

  it.each(['invalid json', JSON.stringify({ ...base(), configHash: 'wrong' })])(
    'never uses a legacy maintenance credential after a broken new declaration',
    (content) => {
      declarationFile('pinejay', content);
      const oldToken = path.join(home, '.config', 'nanoclaw', 'work-authority-token');
      fs.mkdirSync(path.dirname(oldToken), { recursive: true });
      fs.writeFileSync(oldToken, 'synthetic-token');
      expect(() => storageCredentialPath('work-authority-token', home, 'darwin')).toThrow(StorageRootsConfigError);
      expect(() => storageHomeDir(home, 'darwin')).toThrow(StorageRootsConfigError);
    },
  );

  it('treats a dangling new declaration symlink as a broken declaration, not absence', () => {
    const file = declarationFile('pinejay');
    fs.rmSync(file);
    fs.symlinkSync(path.join(home, 'missing'), file);
    expect(() => readStorageRootsConfig(home, 'darwin')).toThrow(/cannot read/);
  });

  it('retains a lone legacy maintenance token without selecting a legacy Host installation', () => {
    const legacy = path.join(home, '.config', 'nanoclaw', 'work-authority-token');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, 'synthetic-token');
    expect(storageCredentialPath('work-authority-token', home, 'darwin')).toBe(legacy);
    expect(storageConfigDir(home, 'darwin')).toBe(path.join(home, '.config', 'pinejay'));
    expect(readStorageRootsConfig(home, 'darwin')).toBeNull();
    const current = path.join(home, '.config', 'pinejay', 'work-authority-token');
    fs.mkdirSync(path.dirname(current), { recursive: true });
    fs.writeFileSync(current, 'synthetic-token');
    expect(() => storageCredentialPath('work-authority-token', home, 'darwin')).toThrow(/Both/);
  });

  it('does not borrow old credentials once a new installation is declared', () => {
    declarationFile('pinejay');
    const legacy = path.join(home, '.config', 'nanoclaw', 'work-authority-token');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, 'synthetic-token');
    expect(storageCredentialPath('work-authority-token', home, 'darwin')).toBe(
      path.join(home, '.config', 'pinejay', 'work-authority-token'),
    );
  });

  it('preserves a lone legacy data home and rejects two undeclared homes', () => {
    fs.mkdirSync(path.join(home, '.nanoclaw'));
    expect(storageHomeDir(home, 'darwin')).toBe(path.join(home, '.nanoclaw'));
    fs.mkdirSync(path.join(home, '.pinejay'));
    expect(() => storageHomeDir(home, 'darwin')).toThrow(/Both/);
    expect(storageHomeDir(home, 'linux')).toBe(path.join(home, '.nanoclaw'));
  });
});

describe('rehearsal checkout', () => {
  it('serves the canonical checkout and, in a rehearsal, the checkout the rehearsal runs from', () => {
    const plain = writeStorageRootsConfig(base(), home);
    expect(checkoutsServed(plain)).toEqual(['/srv/checkout']);
    const rehearsal = writeStorageRootsConfig(
      { ...base(), mode: 'rehearsal', rehearsalCheckout: '/tmp/nanoclaw-verification-1' },
      home,
    );
    expect(readStorageRootsConfig(home)).toEqual(rehearsal);
    expect(checkoutsServed(rehearsal)).toEqual(['/srv/checkout', '/tmp/nanoclaw-verification-1']);
  });

  it('matches a checkout by its real path, whichever symlinked spelling is recorded', () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-checkout-'));
    const link = path.join(home, 'checkout-link');
    fs.symlinkSync(real, link);
    try {
      const config = writeStorageRootsConfig({ ...base(), mode: 'rehearsal', rehearsalCheckout: link }, home);
      expect(checkoutsServed(config)).toContain(fs.realpathSync(real));
      expect(physicalPath(link)).toBe(fs.realpathSync(real));
      expect(physicalPath('/nonexistent/checkout')).toBe('/nonexistent/checkout');
    } finally {
      fs.rmSync(real, { recursive: true, force: true });
    }
  });

  it('refuses a rehearsal checkout outside rehearsal mode or as a relative path', () => {
    expect(() => writeStorageRootsConfig({ ...base(), rehearsalCheckout: '/tmp/other' }, home)).toThrow(
      /without "mode": "rehearsal"/,
    );
    expect(() =>
      writeStorageRootsConfig({ ...base(), mode: 'rehearsal', rehearsalCheckout: 'relative/checkout' }, home),
    ).toThrow(/absolute path/);
    expect(readStorageRootsConfig(home)).toBeNull();
  });
});

describe('activation floor', () => {
  it('allows any build when storage was never activated', () => {
    expect(activationFloorRefusal('nano-1.0.100', home)).toBeNull();
  });

  it('refuses a build older than the recorded floor', () => {
    fs.mkdirSync(path.dirname(storageActivationPath(home)), { recursive: true });
    fs.writeFileSync(
      storageActivationPath(home),
      JSON.stringify({
        formatVersion: STORAGE_ROOTS_FORMAT_VERSION,
        installId: 'install-1',
        activatedConfigHash: 'abc',
        activatedAt: '2026-08-15T00:00:00.000Z',
        oldestSupportedForkVersion: 'nano-1.0.270',
      }),
    );

    expect(activationFloorRefusal('nano-1.0.269', home)).toMatch(/older build/);
    expect(activationFloorRefusal('nano-1.0.270', home)).toBeNull();
    expect(activationFloorRefusal('nano-1.1.0', home)).toBeNull();
  });

  it('compares versions numerically, not as strings', () => {
    expect(compareForkVersions('nano-1.0.10', 'nano-1.0.9')).toBeGreaterThan(0);
    expect(compareForkVersions('nano-1.0.270', 'nano-1.0.270')).toBe(0);
    expect(compareForkVersions('nano-1.0.269', 'nano-1.0.270')).toBeLessThan(0);
  });
});
