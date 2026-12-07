import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initDb } from '../../src/shared/db/connection.js';
import { runMigrations } from '../../src/shared/db/migrations/index.js';
import {
  activateDesiredSettings,
  getActiveSettings,
  getInstallationConfigHead,
  setCategoryReaderMode,
  writeDesiredSettings,
} from '../../src/shared/config-store/installation-config-revisions.js';
import { machineBoundSettings } from '../../src/shared/config-store/installation-settings.js';
import { readSetting } from '../../src/shared/config-store/settings-reader.js';

import { applyRehearsalMachineSettings, probeMacChromium } from './rehearsal-machine-settings.js';

const SERVER_CHROMIUM = '/data/nanoclaw/.cache/ms-playwright/chrome-headless-shell-linux-arm64/chrome-headless-shell';
const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

let dir: string;
let dbPath: string;
let messages: string[];

function restoreProductionDb(): string {
  runMigrations(initDb(dbPath));
  const { revision } = writeDesiredSettings({
    settings: {
      NANOCLAW_CHROMIUM_PATH: SERVER_CHROMIUM,
      NANOCLAW_X_USER_DATA_DIR: '/Users/example/.nanoclaw/state/x-browser-profile',
      CODEX_MODEL: 'gpt-5.6-sol',
    },
    actor: 'test',
    source: 'test',
    operationId: 'production',
    expectedDesiredRevisionId: null,
  });
  activateDesiredSettings({ expectedDesiredRevisionId: revision.id, operationId: 'production' });
  for (const category of ['widget', 'feeds', 'tts', 'provider-model']) {
    setCategoryReaderMode(category, 'revision', revision.id);
  }
  closeDb();
  return revision.id;
}

function apply(credentials: Record<string, string>, probe: (key: string) => string | undefined = () => undefined) {
  return applyRehearsalMachineSettings({ dbPath, credentials, probe, log: (message) => messages.push(message) });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rehearsal-machine-settings-'));
  dbPath = path.join(dir, 'v2.db');
  messages = [];
});

afterEach(() => {
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('rehearsal machine-bound settings', () => {
  it('declares every setting that names something on the host machine', () => {
    expect(machineBoundSettings().map((definition) => definition.key)).toEqual([
      'NANOCLAW_X_USER_DATA_DIR',
      'NANOCLAW_CHROMIUM_PATH',
    ]);
  });

  it("replaces the server's values with this Mac's, as a recorded revision the Host reads", () => {
    const production = restoreProductionDb();
    const result = apply({ NANOCLAW_CHROMIUM_PATH: MAC_CHROME });

    initDb(dbPath);
    const active = getActiveSettings();
    expect(active?.NANOCLAW_CHROMIUM_PATH).toBe(MAC_CHROME);
    expect(active).not.toHaveProperty('NANOCLAW_X_USER_DATA_DIR');
    expect(active?.CODEX_MODEL).toBe('gpt-5.6-sol');
    expect(readSetting('NANOCLAW_CHROMIUM_PATH', undefined)).toBe(MAC_CHROME);

    const head = getInstallationConfigHead();
    expect(head?.active_revision_id).toBe(result.revisionId);
    const row = getDb()
      .prepare('SELECT actor, source, reason FROM installation_config_revisions WHERE id = ?')
      .get(result.revisionId) as { actor: string; source: string; reason: string };
    expect(row.actor).toBe('rehearse');
    expect(row.source).toBe('rehearsal-machine-settings');
    expect(row.reason).toContain('预演本机覆盖');
    expect(row.reason).toContain('NANOCLAW_X_USER_DATA_DIR cleared');
    expect(getDb().prepare('SELECT 1 FROM installation_config_revisions WHERE id = ?').get(production)).toBeTruthy();
  });

  it('probes this Mac when the credentials carry no browser', () => {
    restoreProductionDb();
    apply({}, (key) => (key === 'NANOCLAW_CHROMIUM_PATH' ? MAC_CHROME : undefined));
    initDb(dbPath);
    expect(getActiveSettings()?.NANOCLAW_CHROMIUM_PATH).toBe(MAC_CHROME);
    expect(messages).toContain(`NANOCLAW_CHROMIUM_PATH: ${MAC_CHROME} (found on this Mac)`);
  });

  it('clears the browser and says widget rendering is unavailable when this Mac has none', () => {
    restoreProductionDb();
    apply({});
    initDb(dbPath);
    expect(getActiveSettings()).not.toHaveProperty('NANOCLAW_CHROMIUM_PATH');
    expect(readSetting('NANOCLAW_CHROMIUM_PATH', MAC_CHROME)).toBeUndefined();
    expect(messages.some((message) => message.includes('Widget 出图不可用'))).toBe(true);
  });

  it('writes nothing when the database already holds these values', () => {
    restoreProductionDb();
    const first = apply({ NANOCLAW_CHROMIUM_PATH: MAC_CHROME });
    const second = apply({ NANOCLAW_CHROMIUM_PATH: MAC_CHROME });
    expect(first.revisionId).not.toBeNull();
    expect(second.revisionId).toBeNull();
  });

  it('leaves a database without the settings store alone', () => {
    fs.writeFileSync(dbPath, '');
    expect(apply({ NANOCLAW_CHROMIUM_PATH: MAC_CHROME }).revisionId).toBeNull();
  });

  it('leaves production reading unchanged: without a rehearsal rewrite the revision still wins', () => {
    restoreProductionDb();
    initDb(dbPath);
    expect(readSetting('NANOCLAW_CHROMIUM_PATH', MAC_CHROME)).toBe(SERVER_CHROMIUM);
  });
});

describe('probeMacChromium', () => {
  const home = '/Users/someone';

  it('prefers an installed Chrome, then the user Applications folder', () => {
    expect(probeMacChromium(home, (file) => file === MAC_CHROME, 'darwin')).toBe(MAC_CHROME);
    const userChromium = path.join(home, 'Applications', 'Chromium.app', 'Contents', 'MacOS', 'Chromium');
    expect(probeMacChromium(home, (file) => file === userChromium, 'darwin')).toBe(userChromium);
  });

  it('falls back to the newest Playwright headless shell', () => {
    const cache = path.join(dir, 'Library', 'Caches', 'ms-playwright');
    for (const version of ['1208', '1243']) {
      const shell = path.join(cache, `chromium_headless_shell-${version}`, 'chrome-headless-shell-mac-arm64');
      fs.mkdirSync(shell, { recursive: true });
      fs.writeFileSync(path.join(shell, 'chrome-headless-shell'), '');
    }
    const exists = (file: string) => file.startsWith(dir) && fs.existsSync(file);
    expect(probeMacChromium(dir, exists, 'darwin')).toBe(
      path.join(cache, 'chromium_headless_shell-1243', 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
    );
  });

  it('finds nothing off macOS or on a Mac without a browser', () => {
    expect(probeMacChromium(home, () => true, 'linux')).toBeUndefined();
    expect(probeMacChromium(dir, () => false, 'darwin')).toBeUndefined();
  });
});
