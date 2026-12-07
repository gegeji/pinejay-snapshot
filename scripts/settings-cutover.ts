#!/usr/bin/env tsx
/**
 * Report which setting categories are ready to switch, and switch one.
 *
 * This script switches readers by category. This is the gate: a category may only
 * be switched when every key it declares agrees between the checkout `.env` and
 * the active revision, because after the switch the environment stops being
 * consulted and a disagreement becomes a silent behaviour change.
 *
 *   pnpm exec tsx scripts/settings-cutover.ts              # report every category
 *   pnpm exec tsx scripts/settings-cutover.ts --switch tts # switch one
 *   pnpm exec tsx scripts/settings-cutover.ts --rollback tts
 *
 * Rollback is deliberately not gated: returning a category to the legacy source
 * must always be possible, including — especially — when the two sources
 * disagree, which is the situation a rollback exists for.
 */
import path from 'node:path';
import process from 'node:process';

import { DATA_DIR } from '../src/shared/config.js';
import { closeDb, initDb } from '../src/shared/db/connection.js';
import { runMigrations } from '../src/shared/db/migrations/index.js';
import {
  getCategoryReaderMode,
  getInstallationConfigHead,
  setCategoryReaderMode,
} from '../src/shared/config-store/installation-config-revisions.js';
import {
  SETTING_DEFINITIONS,
  type SettingCategory,
  isCategoryWired,
} from '../src/shared/config-store/installation-settings.js';
import { readDeclaredSettingsFromEnvFile } from '../src/shared/config-store/legacy-env-file.js';
import { categoryShadowReport, listShadowMismatches } from '../src/shared/config-store/settings-reader.js';

function valueAfter(flag: string): string | null {
  const index = process.argv.indexOf(flag);
  return index === -1 ? null : (process.argv[index + 1] ?? null);
}

function categories(): SettingCategory[] {
  return [...new Set(SETTING_DEFINITIONS.map((definition) => definition.category))];
}

function main(): number {
  runMigrations(initDb(path.join(DATA_DIR, 'v2.db')));

  const legacy = readDeclaredSettingsFromEnvFile();
  const head = getInstallationConfigHead();
  const switchTo = valueAfter('--switch');
  const rollback = valueAfter('--rollback');

  if (rollback) {
    setCategoryReaderMode(rollback, 'legacy', null);
    console.log(`${rollback}: reader mode is now legacy`);
    return 0;
  }

  if (switchTo) {
    if (!categories().includes(switchTo as SettingCategory)) {
      console.error(`unknown category ${switchTo}; known: ${categories().join(', ')}`);
      return 2;
    }
    if (!head?.active_revision_id) {
      console.error('no active revision; run scripts/backfill-installation-settings.ts --apply first');
      return 2;
    }
    if (!isCategoryWired(switchTo as SettingCategory)) {
      console.error(`${switchTo} has no migrated reader yet; switching it would record a cutover that does not happen`);
      return 2;
    }
    const report = categoryShadowReport(switchTo as SettingCategory, legacy);
    if (!report.readyToSwitch) {
      console.error(`${switchTo} is not ready to switch`);
      if (report.missingInRevision.length > 0) {
        console.error(`  missing from the active revision: ${report.missingInRevision.join(', ')}`);
      }
      if (report.mismatched.length > 0) console.error(`  values differ: ${report.mismatched.join(', ')}`);
      return 1;
    }
    setCategoryReaderMode(switchTo, 'revision', head.active_revision_id);
    console.log(`${switchTo}: reader mode is now revision, checked against ${head.active_revision_id}`);
    return 0;
  }

  console.log(`active revision: ${head?.active_revision_id ?? '(none)'}`);
  for (const category of categories()) {
    const report = categoryShadowReport(category, legacy);
    const mode = getCategoryReaderMode(category);
    const detail = !isCategoryWired(category)
      ? 'reader not migrated'
      : report.readyToSwitch
        ? 'ready'
        : `missing=${report.missingInRevision.join('|') || '-'} differ=${report.mismatched.join('|') || '-'}`;
    console.log(`  ${category.padEnd(18)} keys=${String(report.keys).padStart(2)} mode=${mode.padEnd(8)} ${detail}`);
  }

  const mismatches = listShadowMismatches();
  if (mismatches.length > 0) {
    console.log(`\nrecorded shadow mismatches (${mismatches.length}):`);
    for (const mismatch of mismatches) {
      console.log(
        `  ${mismatch.setting_key}: legacy=${String(mismatch.legacy_value)} revision=${String(mismatch.revision_value)} seen=${mismatch.observations}`,
      );
    }
  }
  return 0;
}

let code = 0;
try {
  code = main();
} finally {
  closeDb();
}
process.exit(code);
