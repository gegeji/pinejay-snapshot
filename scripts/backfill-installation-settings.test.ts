import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { DATA_DIR } from '../src/shared/config.js';
import { closeDb, initDb } from '../src/shared/db/connection.js';
import { runMigrations } from '../src/shared/db/migrations/index.js';
import { getActiveSettings } from '../src/shared/config-store/installation-config-revisions.js';
import { storageRoots } from '../src/shared/storage/roots.js';

const script = path.join(import.meta.dirname, 'backfill-installation-settings.ts');
const tsxLoader = pathToFileURL(path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
const credentialsFile = path.join(storageRoots().configRoot, 'credentials.env');
const dbPath = path.join(DATA_DIR, 'v2.db');
const checkout = path.join(path.dirname(DATA_DIR), 'server-checkout');

function run(...args: string[]): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, ['--import', tsxLoader, script, ...args], {
    cwd: checkout,
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'test' },
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function activeSettings(): Record<string, unknown> | null {
  runMigrations(initDb(dbPath));
  try {
    return getActiveSettings();
  } finally {
    closeDb();
  }
}

function writeCredentials(lines: string[]): void {
  fs.writeFileSync(credentialsFile, `${lines.join('\n')}\n`);
}

const initial = [
  'ANTHROPIC_MODEL=model-a',
  'CODEX_MODEL=model-c',
  'WORD_DAILY_AI_MAX=3',
  'WIDGET_HOSTNAME=widgets.example',
];

beforeAll(() => {
  fs.mkdirSync(checkout, { recursive: true });
  fs.mkdirSync(path.dirname(credentialsFile), { recursive: true });
});

beforeEach(() => {
  fs.rmSync(dbPath, { force: true });
  writeCredentials(initial);
  const seeded = run('--apply');
  expect(seeded.status, seeded.output).toBe(0);
});

afterAll(() => {
  fs.rmSync(checkout, { recursive: true, force: true });
});

describe('backfill-installation-settings --rewrite --apply', () => {
  it('changes the edited key and keeps every other setting of the installation', () => {
    writeCredentials(initial.map((line) => (line.startsWith('CODEX_MODEL=') ? 'CODEX_MODEL=model-d' : line)));

    const result = run('--rewrite', '--apply');

    expect(result.status, result.output).toBe(0);
    expect(activeSettings()).toEqual({
      ANTHROPIC_MODEL: 'model-a',
      CODEX_MODEL: 'model-d',
      WORD_DAILY_AI_MAX: '3',
      WIDGET_HOSTNAME: 'widgets.example',
    });
  });

  it('refuses to write when the credentials file supplies no declared setting', () => {
    const before = activeSettings();
    writeCredentials(['# nothing declared here']);

    const result = run('--rewrite', '--apply');

    expect(result.status).toBe(1);
    expect(activeSettings()).toEqual(before);
  });

  it('refuses to drop a key that is missing from the file unless it is named with --unset', () => {
    const before = activeSettings();
    writeCredentials(initial.filter((line) => !line.startsWith('WIDGET_HOSTNAME=')));

    const refused = run('--rewrite', '--apply');
    expect(refused.status).toBe(1);
    expect(refused.output).toContain('WIDGET_HOSTNAME');
    expect(activeSettings()).toEqual(before);

    const confirmed = run('--rewrite', '--apply', '--unset', 'WIDGET_HOSTNAME');
    expect(confirmed.status, confirmed.output).toBe(0);
    expect(activeSettings()).toEqual({ ANTHROPIC_MODEL: 'model-a', CODEX_MODEL: 'model-c', WORD_DAILY_AI_MAX: '3' });
  });
});
