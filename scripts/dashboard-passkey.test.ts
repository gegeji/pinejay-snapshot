import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { closeDb, initDb } from '../src/shared/db/connection.js';
import { runMigrations } from '../src/shared/db/migrations/index.js';
import { storePublicAccess } from '../src/shared/runtime-board/public-access-settings.js';

const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function installation(): string {
  const base = fs.mkdtempSync(path.join(process.env.PINEJAY_TEST_STORAGE_SANDBOX ?? os.tmpdir(), 'dashboard-passkey-'));
  roots.push(base);
  const root = path.join(base, 'checkout');
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'));
  return root;
}

function run(root: string, command: string, extraEnv: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: path.join(path.dirname(root), 'home'),
    ...extraEnv,
  };
  delete env.NANOCLAW_DASHBOARD_PUBLIC_ORIGIN;
  delete env.NANOCLAW_DASHBOARD_PUBLIC_PORT;
  Object.assign(env, extraEnv);
  return spawnSync(
    process.execPath,
    ['--import', tsxLoader, path.join(import.meta.dirname, 'dashboard-passkey.ts'), command],
    { cwd: root, encoding: 'utf8', env },
  );
}

describe('dashboard-passkey host script', () => {
  it('names both ways to enable the listener when nothing is configured', () => {
    const result = run(installation(), 'enroll');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('No public listener is configured');
    expect(result.stderr).toContain('Access devices');
  });

  it('issues an enrollment link for the origin saved from the panel, without any environment variable', () => {
    const root = installation();
    runMigrations(initDb(path.join(root, 'data', 'v2.db')));
    storePublicAccess({ origin: 'https://panel.example.com', port: 3011 }, 'operator', 'op-script');
    closeDb();
    const result = run(root, 'enroll');
    expect(result.stderr).not.toContain('No public listener');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('https://panel.example.com/');
  });

  it('lets the environment win over a saved pair', () => {
    const root = installation();
    runMigrations(initDb(path.join(root, 'data', 'v2.db')));
    storePublicAccess({ origin: 'https://panel.example.com', port: 3011 }, 'operator', 'op-script-env');
    closeDb();
    const result = run(root, 'enroll', {
      NANOCLAW_DASHBOARD_PUBLIC_ORIGIN: 'https://env.example.com',
      NANOCLAW_DASHBOARD_PUBLIC_PORT: '3099',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('https://env.example.com/');
  });
});
