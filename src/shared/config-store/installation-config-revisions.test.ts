import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initDb } from '../db/connection.js';
import { runMigrations } from '../db/migrations/index.js';

import {
  InstallationConfigConflictError,
  activateDesiredSettings,
  getActiveSettings,
  getInstallationConfigHead,
  getInstallationConfigRevision,
  getCategoryReaderMode,
  setCategoryReaderMode,
  setInstallationReaderMode,
  writeDesiredSettings,
} from './installation-config-revisions.js';
import {
  CUTOVER_WIRED_CATEGORIES,
  SETTING_DEFINITIONS,
  normalizeSettings,
  settingsInCategory,
} from './installation-settings.js';
import { readDeclaredSettingsFromEnvFile } from './legacy-env-file.js';
import { categoryShadowReport, listShadowMismatches, readSetting } from './settings-reader.js';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-installation-settings-'));
  runMigrations(initDb(path.join(dir, 'v2.db')));
});

afterEach(() => {
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeAndActivate(settings: Record<string, string>, operationId: string): string {
  const head = getInstallationConfigHead();
  const written = writeDesiredSettings({
    settings,
    actor: 'test',
    source: 'test',
    operationId,
    expectedDesiredRevisionId: head?.desired_revision_id ?? null,
  });
  activateDesiredSettings({ expectedDesiredRevisionId: written.revision.id, operationId });
  return written.revision.id;
}

describe('installation settings schema', () => {
  it('declares a category and an activation policy for every key', () => {
    const incomplete = SETTING_DEFINITIONS.filter(
      (definition) => !definition.category || !definition.activation || definition.purpose.trim() === '',
    ).map((definition) => definition.key);

    expect(incomplete).toEqual([]);
  });

  it('drops keys it does not declare, so a backfill cannot carry a credential in', () => {
    const normalized = normalizeSettings({
      NANOCLAW_TTS_CACHE_DIR: '1',
      OPENAI_API_KEY: 'sk-should-never-be-stored',
      TELEGRAM_BOT_TOKEN: 'also-secret',
    });

    expect(normalized).toEqual({ NANOCLAW_TTS_CACHE_DIR: '1' });
  });

  it('normalizes in declaration order so an unchanged payload keeps its hash', () => {
    const a = normalizeSettings({ CODEX_MODEL: '1', NANOCLAW_TTS_CACHE_DIR: 'x' });
    const b = normalizeSettings({ NANOCLAW_TTS_CACHE_DIR: 'x', CODEX_MODEL: '1' });

    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

describe('installation settings write path', () => {
  it('refuses a write whose expected desired revision is stale', () => {
    writeAndActivate({ NANOCLAW_TTS_CACHE_DIR: '1' }, 'op-1');

    expect(() =>
      writeDesiredSettings({
        settings: { NANOCLAW_TTS_CACHE_DIR: '0' },
        actor: 'test',
        source: 'test',
        operationId: 'op-2',
        expectedDesiredRevisionId: null,
      }),
    ).toThrow(InstallationConfigConflictError);
  });

  it('treats a repeated operation id with the same payload as a replay, not a conflict', () => {
    const head = getInstallationConfigHead();
    const first = writeDesiredSettings({
      settings: { NANOCLAW_TTS_CACHE_DIR: '1' },
      actor: 'test',
      source: 'test',
      operationId: 'op-same',
      expectedDesiredRevisionId: head?.desired_revision_id ?? null,
    });
    const second = writeDesiredSettings({
      settings: { NANOCLAW_TTS_CACHE_DIR: '1' },
      actor: 'test',
      source: 'test',
      operationId: 'op-same',
      expectedDesiredRevisionId: null,
    });

    expect(second.outcome).toBe('replayed');
    expect(second.revision.id).toBe(first.revision.id);
  });

  it('rejects a repeated operation id carrying a different payload', () => {
    writeAndActivate({ NANOCLAW_TTS_CACHE_DIR: '1' }, 'op-x');

    expect(() =>
      writeDesiredSettings({
        settings: { NANOCLAW_TTS_CACHE_DIR: '0' },
        actor: 'test',
        source: 'test',
        operationId: 'op-x',
        expectedDesiredRevisionId: null,
      }),
    ).toThrow(/different payload/);
  });
});

describe('shadow reading', () => {
  it('returns the legacy value in legacy mode even when the revision disagrees', () => {
    writeAndActivate({ NANOCLAW_TTS_CACHE_DIR: '1' }, 'op-shadow');

    const value = readSetting('NANOCLAW_TTS_CACHE_DIR', '0');

    expect(value).toBe('0');
  });

  it('records a mismatch once per key rather than once per read', () => {
    writeAndActivate({ NANOCLAW_TTS_CACHE_DIR: '1' }, 'op-shadow-2');

    for (let i = 0; i < 5; i += 1) readSetting('NANOCLAW_TTS_CACHE_DIR', '0');

    const mismatches = listShadowMismatches();
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0]?.observations).toBe(5);
    expect(mismatches[0]?.legacy_value).toBe('0');
    expect(mismatches[0]?.revision_value).toBe('1');
  });

  it('clears a mismatch once the two sources agree again', () => {
    writeAndActivate({ NANOCLAW_TTS_CACHE_DIR: '1' }, 'op-shadow-3');
    readSetting('NANOCLAW_TTS_CACHE_DIR', '0');
    expect(listShadowMismatches()).toHaveLength(1);

    readSetting('NANOCLAW_TTS_CACHE_DIR', '1');

    expect(listShadowMismatches()).toEqual([]);
  });

  it('answers from the revision with no environment fallback once switched', () => {
    writeAndActivate({ NANOCLAW_TTS_CACHE_DIR: '1' }, 'op-cut');
    setInstallationReaderMode('revision');

    expect(readSetting('NANOCLAW_TTS_CACHE_DIR', '0')).toBe('1');
    expect(readSetting('CODEX_MODEL', 'from-env')).toBeUndefined();
  });

  it('refuses a key the schema does not declare', () => {
    expect(() => readSetting('SOME_UNDECLARED_KEY', undefined)).toThrow(/Unknown installation setting/);
  });
});

describe('per-category readiness', () => {
  it('reports a category ready only when every declared key agrees', () => {
    const tts = settingsInCategory('tts');
    const env: Record<string, string> = {};
    const revision: Record<string, string> = {};
    for (const definition of tts) {
      env[definition.key] = 'same';
      revision[definition.key] = 'same';
    }
    writeAndActivate(revision, 'op-cat');

    expect(categoryShadowReport('tts', env).readyToSwitch).toBe(true);

    env[tts[0]!.key] = 'different';
    const report = categoryShadowReport('tts', env);
    expect(report.readyToSwitch).toBe(false);
    expect(report.mismatched).toEqual([tts[0]!.key]);
  });

  it('does not treat a setting absent from both sources as a gap', () => {
    writeAndActivate({}, 'op-empty');

    expect(categoryShadowReport('tts', {})).toMatchObject({
      missingInRevision: [],
      mismatched: [],
      readyToSwitch: true,
    });
  });

  it('flags a key the environment sets and the revision does not', () => {
    writeAndActivate({}, 'op-partial');

    const report = categoryShadowReport('tts', { NANOCLAW_TTS_CACHE_DIR: '1' });

    expect(report.missingInRevision).toEqual(['NANOCLAW_TTS_CACHE_DIR']);
    expect(report.readyToSwitch).toBe(false);
  });

  it('keeps the active settings readable after activation', () => {
    writeAndActivate({ NANOCLAW_TTS_CACHE_DIR: '1', CODEX_MODEL: 'gpt-x' }, 'op-active');

    expect(getActiveSettings()).toEqual({ NANOCLAW_TTS_CACHE_DIR: '1', CODEX_MODEL: 'gpt-x' });
  });
});

describe('keys retired from the schema', () => {
  const RETIRED = { NANOCLAW_TTS_ENABLED: '1', NANOCLAW_TTS_TELEGRAM_TARGETS: '*' };

  function activateOlderPayload(operationId: string): string {
    const revisionId = writeAndActivate({ NANOCLAW_TTS_CACHE_DIR: 'x' }, operationId);
    getDb()
      .prepare(`UPDATE installation_config_revisions SET config_json = ? WHERE id = ?`)
      .run(JSON.stringify({ ...RETIRED, NANOCLAW_TTS_CACHE_DIR: 'x' }), revisionId);
    return revisionId;
  }

  it('reads the declared keys of a revision that still carries retired ones', () => {
    const revisionId = activateOlderPayload('op-older');
    setCategoryReaderMode('tts', 'revision', revisionId);

    expect(readSetting('NANOCLAW_TTS_CACHE_DIR', undefined)).toBe('x');
    expect(categoryShadowReport('tts', { ...RETIRED, NANOCLAW_TTS_CACHE_DIR: 'x' })).toMatchObject({
      missingInRevision: [],
      mismatched: [],
      readyToSwitch: true,
    });
  });

  it('leaves them behind in the next revision without touching the older one', () => {
    const revisionId = activateOlderPayload('op-older-2');
    const before = getInstallationConfigRevision(revisionId)!.config_json;

    const nextId = writeAndActivate({ ...getActiveSettings()!, CODEX_MODEL: 'm' }, 'op-next');

    expect(JSON.parse(getInstallationConfigRevision(nextId)!.config_json)).toEqual({
      NANOCLAW_TTS_CACHE_DIR: 'x',
      CODEX_MODEL: 'm',
    });
    expect(getInstallationConfigRevision(revisionId)!.config_json).toBe(before);
  });

  it('does not take them from an env file', () => {
    const envFile = path.join(dir, '.env');
    fs.writeFileSync(envFile, 'NANOCLAW_TTS_TELEGRAM_TARGETS=*\nNANOCLAW_TTS_CACHE_DIR=x\n');

    expect(readDeclaredSettingsFromEnvFile(envFile)).toEqual({ NANOCLAW_TTS_CACHE_DIR: 'x' });
  });
});

describe('per-category reader modes', () => {
  it('inherits the installation default until a category is switched', () => {
    expect(getCategoryReaderMode('tts')).toBe('legacy');
    setInstallationReaderMode('revision');
    expect(getCategoryReaderMode('tts')).toBe('revision');
  });

  it('switches one category without moving the others', () => {
    const revisionId = writeAndActivate({ NANOCLAW_TTS_CACHE_DIR: '1' }, 'op-cat-mode');
    setCategoryReaderMode('tts', 'revision', revisionId);

    expect(getCategoryReaderMode('tts')).toBe('revision');
    expect(getCategoryReaderMode('widget')).toBe('legacy');
  });

  it('refuses to switch without the revision it was checked against', () => {
    expect(() => setCategoryReaderMode('tts', 'revision', null)).toThrow(/requires the revision id/);
  });

  it('always allows a rollback, including when the two sources disagree', () => {
    const revisionId = writeAndActivate({ NANOCLAW_TTS_CACHE_DIR: '1' }, 'op-rollback');
    setCategoryReaderMode('tts', 'revision', revisionId);
    setCategoryReaderMode('tts', 'legacy', null);

    expect(getCategoryReaderMode('tts')).toBe('legacy');
  });

  it('reads a switched category from the revision and leaves an unswitched one alone', () => {
    const revisionId = writeAndActivate({ NANOCLAW_TTS_CACHE_DIR: '1', WIDGET_HOSTNAME: 'from-revision' }, 'op-mixed');
    setCategoryReaderMode('tts', 'revision', revisionId);

    expect(readSetting('NANOCLAW_TTS_CACHE_DIR', '0')).toBe('1');
    expect(readSetting('WIDGET_HOSTNAME', 'from-env')).toBe('from-env');
  });

  it('only claims a category is wired when its readers were actually migrated', () => {
    const declared = new Set(SETTING_DEFINITIONS.map((definition) => definition.category));
    for (const category of CUTOVER_WIRED_CATEGORIES) expect(declared.has(category)).toBe(true);
    expect(CUTOVER_WIRED_CATEGORIES.length).toBeGreaterThan(0);
  });
});
