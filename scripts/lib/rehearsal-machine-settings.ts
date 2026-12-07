import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { closeDb, hasTable, initDb } from '../../src/shared/db/connection.js';
import {
  activateDesiredSettings,
  getActiveSettings,
  getInstallationConfigHead,
  writeDesiredSettings,
} from '../../src/shared/config-store/installation-config-revisions.js';
import { machineBoundSettings } from '../../src/shared/config-store/installation-settings.js';

const UNAVAILABLE: Record<string, string> = {
  NANOCLAW_CHROMIUM_PATH: 'widget rendering is unavailable (Widget 出图不可用)',
  NANOCLAW_X_USER_DATA_DIR: 'the X fetcher is unavailable',
};

export function probeMacChromium(
  home: string,
  exists: (file: string) => boolean = fs.existsSync,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== 'darwin') return undefined;
  const apps = [
    ['Google Chrome.app', 'Google Chrome'],
    ['Chromium.app', 'Chromium'],
    ['Google Chrome for Testing.app', 'Google Chrome for Testing'],
  ];
  for (const dir of ['/Applications', path.join(home, 'Applications')]) {
    for (const [bundle, binary] of apps) {
      const candidate = path.join(dir, bundle, 'Contents', 'MacOS', binary);
      if (exists(candidate)) return candidate;
    }
  }
  const playwright = path.join(home, 'Library', 'Caches', 'ms-playwright');
  if (!fs.existsSync(playwright)) return undefined;
  const shells = fs
    .readdirSync(playwright)
    .filter((name) => name.startsWith('chromium_headless_shell-'))
    .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
  for (const shell of shells) {
    for (const arch of ['mac-arm64', 'mac-x64']) {
      const candidate = path.join(playwright, shell, `chrome-headless-shell-${arch}`, 'chrome-headless-shell');
      if (exists(candidate)) return candidate;
    }
  }
  return undefined;
}

export interface MachineSettingsInput {
  dbPath: string;
  credentials: Record<string, string>;
  probe: (key: string) => string | undefined;
  log: (message: string) => void;
}

export interface MachineSettingsResult {
  settings: Record<string, string | undefined>;
  revisionId: string | null;
}

export function applyRehearsalMachineSettings(input: MachineSettingsInput): MachineSettingsResult {
  const local: Record<string, string | undefined> = {};
  const notes: string[] = [];
  for (const { key } of machineBoundSettings()) {
    const fromCredentials = input.credentials[key]?.trim() || undefined;
    const value = fromCredentials ?? input.probe(key);
    local[key] = value;
    if (value) {
      input.log(`${key}: ${value} (${fromCredentials ? 'credentials' : 'found on this Mac'})`);
      notes.push(`${key}=${value}`);
    } else {
      input.log(`${key}: no value on this Mac, cleared; ${UNAVAILABLE[key] ?? 'the default applies'}`);
      notes.push(`${key} cleared`);
    }
  }

  const db = initDb(input.dbPath);
  try {
    if (!hasTable(db, 'installation_config_head')) return { settings: local, revisionId: null };
    const active = getActiveSettings();
    const next: Record<string, string | undefined> = { ...(active ?? {}), ...local };
    const unchanged = Object.keys(local).every((key) => (active?.[key] ?? undefined) === local[key]);
    if (unchanged) return { settings: local, revisionId: null };

    const operationId = `rehearsal-machine-settings-${crypto.randomUUID()}`;
    const { revision } = writeDesiredSettings({
      settings: next,
      actor: 'rehearse',
      source: 'rehearsal-machine-settings',
      operationId,
      expectedDesiredRevisionId: getInstallationConfigHead()?.desired_revision_id ?? null,
      reason: `预演本机覆盖 (rehearsal machine-local override): ${notes.join('; ')}`,
    });
    activateDesiredSettings({ expectedDesiredRevisionId: revision.id, operationId });
    input.log(`machine-bound settings written as revision ${revision.revision_number}`);
    return { settings: local, revisionId: revision.id };
  } finally {
    closeDb();
  }
}
