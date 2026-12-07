import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll } from 'vitest';

import { _testOnly_resetInstallPaths } from '../../src/shared/storage/install-paths.js';
import { STORAGE_ROOTS_FORMAT_VERSION, writeStorageRootsConfig } from '../../src/shared/storage/roots-config.js';
import { _testOnly_resetStorageRoots } from '../../src/shared/storage/roots.js';
import { TEST_STORAGE_SANDBOX_ENV } from '../../src/shared/storage/test-guard.js';

const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pinejay-test-storage-')));
const home = path.join(sandbox, 'home');
fs.mkdirSync(home);

process.env.COREPACK_HOME ??= path.join(
  process.env.XDG_CACHE_HOME ?? path.join(process.env.HOME ?? os.homedir(), '.cache'),
  'node',
  'corepack',
);
// Playwright looks for its browsers under HOME too; point it at the developer's
// download so suites that render in Chromium find it. Windows keys it off
// LOCALAPPDATA, which stays untouched.
if (process.platform !== 'win32') {
  const developerHome = process.env.HOME ?? os.homedir();
  process.env.PLAYWRIGHT_BROWSERS_PATH ??=
    process.platform === 'darwin'
      ? path.join(developerHome, 'Library', 'Caches', 'ms-playwright')
      : path.join(process.env.XDG_CACHE_HOME ?? path.join(developerHome, '.cache'), 'ms-playwright');
}
process.env.HOME = home;
process.env[TEST_STORAGE_SANDBOX_ENV] = sandbox;
delete process.env.NANOCLAW_CODE_ROOT;
delete process.env.NANOCLAW_CONFIG_ROOT;

writeStorageRootsConfig(
  {
    formatVersion: STORAGE_ROOTS_FORMAT_VERSION,
    installId: '00000000-0000-4000-8000-000000000000',
    codeRoot: process.cwd(),
    configRoot: path.join(sandbox, 'config'),
    stateRoot: path.join(sandbox, 'state'),
    workspaceRoot: path.join(sandbox, 'workspaces'),
    cacheRoot: path.join(sandbox, 'cache'),
  },
  home,
  { createOnly: true },
);
_testOnly_resetStorageRoots();
_testOnly_resetInstallPaths();

afterAll(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});
