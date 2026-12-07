import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDefaultWriteBackends } from '../../core/runtime-board/write-backends.js';
import { _testOnly_resetInstallPaths } from '../storage/install-paths.js';
import { readStorageRootsConfig, storageRootsPath, writeStorageRootsConfig } from '../storage/roots-config.js';
import { TEST_STORAGE_SANDBOX_ENV } from '../storage/test-guard.js';
import { doctor } from './commands.js';

let checkout: string;
let stateRoot: string;
let originalDeclaration: string;

beforeEach(() => {
  const sandbox = process.env[TEST_STORAGE_SANDBOX_ENV];
  if (!sandbox) throw new Error('test storage sandbox is not set up');
  checkout = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pinejay-backup-data-root-checkout-')));
  execFileSync('git', ['init', '-b', 'main'], { cwd: checkout, stdio: 'ignore' });
  fs.mkdirSync(path.join(checkout, 'coordination'));
  stateRoot = fs.mkdtempSync(path.join(sandbox, 'backup-data-root-state-'));

  originalDeclaration = fs.readFileSync(storageRootsPath(), 'utf8');
  const declared = readStorageRootsConfig();
  if (!declared) throw new Error('test storage declaration is missing');
  const { configHash: _hash, ...config } = declared;
  writeStorageRootsConfig({ ...config, codeRoot: checkout, stateRoot });
  _testOnly_resetInstallPaths();
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.writeFileSync(storageRootsPath(), originalDeclaration, { mode: 0o600 });
  _testOnly_resetInstallPaths();
  fs.rmSync(checkout, { recursive: true, force: true });
  fs.rmSync(stateRoot, { recursive: true, force: true });
});

describe('backup state read from the declared data root', () => {
  it('lists the archives under the data root, not under the checkout', async () => {
    fs.mkdirSync(path.join(stateRoot, 'backups'));
    fs.writeFileSync(path.join(stateRoot, 'backups', 'nanoclaw-backup-real.tar.gz'), 'real');
    fs.mkdirSync(path.join(checkout, 'data', 'backups'), { recursive: true });
    fs.writeFileSync(path.join(checkout, 'data', 'backups', 'nanoclaw-backup-stale.tar.gz'), 'stale');
    vi.spyOn(process, 'cwd').mockReturnValue(checkout);

    const status = await createDefaultWriteBackends().getBackupStatus();

    expect(status.backups.map((backup) => backup.name)).toEqual(['nanoclaw-backup-real.tar.gz']);
  });

  it('doctor checks the central database under the data root', () => {
    fs.writeFileSync(path.join(stateRoot, 'v2.db'), '');

    const result = doctor({ cwd: checkout });

    expect(result.details?.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining(path.join(stateRoot, 'v2.db'))]),
    );
  });
});
