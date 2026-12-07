import { getDb } from '../db/connection.js';
import { log } from '../log.js';

import { getActiveSettings, getCategoryReaderMode } from './installation-config-revisions.js';
import { type SettingCategory, settingDefinition, settingsInCategory } from './installation-settings.js';

export interface ShadowMismatch {
  setting_key: string;
  legacy_value: string | null;
  revision_value: string | null;
  observations: number;
  first_seen_at: string;
  last_seen_at: string;
}

export function recordShadowMismatch(
  key: string,
  legacyValue: string | undefined,
  revisionValue: string | undefined,
): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO installation_config_shadow_mismatches
         (setting_key, legacy_value, revision_value, observations, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, 1, ?, ?)
       ON CONFLICT(setting_key) DO UPDATE SET
         legacy_value = excluded.legacy_value,
         revision_value = excluded.revision_value,
         observations = installation_config_shadow_mismatches.observations + 1,
         last_seen_at = excluded.last_seen_at`,
    )
    .run(key, legacyValue ?? null, revisionValue ?? null, now, now);
}

export function clearShadowMismatch(key: string): void {
  getDb().prepare(`DELETE FROM installation_config_shadow_mismatches WHERE setting_key = ?`).run(key);
}

export function listShadowMismatches(): ShadowMismatch[] {
  return getDb()
    .prepare(`SELECT * FROM installation_config_shadow_mismatches ORDER BY setting_key`)
    .all() as ShadowMismatch[];
}

export function readSetting(key: string, legacyValue: string | undefined): string | undefined {
  const definition = settingDefinition(key);
  if (!definition) throw new Error(`Unknown installation setting: ${key}`);

  let mode: 'legacy' | 'revision';
  let revisionValue: string | undefined;
  try {
    mode = getCategoryReaderMode(definition.category);
    revisionValue = getActiveSettings()?.[key];
  } catch (error) {
    log.warn('Installation settings unavailable; using the caller-supplied legacy value', {
      settingKey: key,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    return legacyValue;
  }

  if (mode === 'revision') return revisionValue;

  if (revisionValue !== undefined && revisionValue !== legacyValue) {
    recordShadowMismatch(key, legacyValue, revisionValue);
  } else if (revisionValue !== undefined) {
    clearShadowMismatch(key);
  }

  return legacyValue;
}

export interface CategoryShadowReport {
  category: SettingCategory;
  keys: number;
  missingInRevision: string[];
  mismatched: string[];
  readyToSwitch: boolean;
}

export function categoryShadowReport(
  category: SettingCategory,
  legacyValues: Record<string, string | undefined>,
): CategoryShadowReport {
  const active = getActiveSettings() ?? {};
  const definitions = settingsInCategory(category);

  const missingInRevision: string[] = [];
  const mismatched: string[] = [];
  for (const definition of definitions) {
    const legacyValue = legacyValues[definition.key];
    const revisionValue = active[definition.key];
    if (revisionValue === undefined) {
      if (legacyValue !== undefined) missingInRevision.push(definition.key);
      continue;
    }
    if (revisionValue !== legacyValue) mismatched.push(definition.key);
  }

  return {
    category,
    keys: definitions.length,
    missingInRevision,
    mismatched,
    readyToSwitch: missingInRevision.length === 0 && mismatched.length === 0,
  };
}
