import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll } from 'bun:test';

const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pinejay-test-storage-')));
const home = path.join(sandbox, 'home');
fs.mkdirSync(home);

process.env.COREPACK_HOME ??= path.join(
  process.env.XDG_CACHE_HOME ?? path.join(process.env.HOME ?? os.homedir(), '.cache'),
  'node',
  'corepack',
);
// Simulate the image only after every profile and project write points into this test sandbox.
delete process.env.CODEX_HOME;
delete process.env.CLAUDE_CONFIG_DIR;
process.env.HOME = home;
process.env.PINEJAY_AGENT_CONTAINER = '1';
process.env.PINEJAY_TEST_STORAGE_SANDBOX = sandbox;

afterAll(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});
