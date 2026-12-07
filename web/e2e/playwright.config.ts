import { defineConfig, devices } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';

import { E2E_PORT } from './helpers/port';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '../..');
const TMP_DATA_DIR = resolve(__dirname, '.tmp/data');
const TMP_HOME_DIR = (process.env.RUNTIME_BOARD_E2E_HOME ??= resolve(tmpdir(), 'pinejay-e2e-home'));
const PORT = E2E_PORT;
const LOOPBACK_TOKEN = (process.env.RUNTIME_BOARD_E2E_LOOPBACK_TOKEN ??= randomBytes(16).toString('hex'));
const MACOS_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const localExecutable = existsSync(MACOS_CHROME) ? MACOS_CHROME : undefined;

export default defineConfig({
  testDir: '.',
  testMatch: ['scenarios/**/*.spec.ts', 'perf/**/*.spec.ts'],

  fullyParallel: false,
  workers: 1,

  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  outputDir: '.test-results',

  timeout: 30_000,
  expect: { timeout: 6_000 },

  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },

  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: localExecutable ? { executablePath: localExecutable } : undefined,
      },
    },
  ],

  webServer: {
    command: `cd ${REPO_ROOT} && pnpm build:web && mkdir -p ${TMP_HOME_DIR} && HOME=${TMP_HOME_DIR} ./node_modules/.bin/tsx scripts/runtime-board-server.ts`,
    env: {
      NODE_ENV: 'test',
      RUNTIME_BOARD_PORT: String(PORT),
      NANOCLAW_DATA_DIR: TMP_DATA_DIR,
      NANOCLAW_RUNTIME_BOARD_LOOPBACK_TOKEN: LOOPBACK_TOKEN,
    },
    port: PORT,
    reuseExistingServer: false,
    timeout: 90_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
