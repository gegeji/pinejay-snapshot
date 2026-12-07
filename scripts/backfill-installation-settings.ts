#!/usr/bin/env tsx
import crypto from 'node:crypto';
import path from 'node:path';
import process from 'node:process';

import { DATA_DIR, hostCredentialsFile } from '../src/shared/config.js';
import { closeDb, initDb } from '../src/shared/db/connection.js';
import { runMigrations } from '../src/shared/db/migrations/index.js';
import {
  activateDesiredSettings,
  getActiveSettings,
  getInstallationConfigHead,
  writeDesiredSettings,
} from '../src/shared/config-store/installation-config-revisions.js';
import { SETTING_DEFINITIONS, normalizeSettings } from '../src/shared/config-store/installation-settings.js';
import { readDeclaredSettingsFromEnvFile } from '../src/shared/config-store/legacy-env-file.js';

const apply = process.argv.includes('--apply');
/**
 * Create the NEXT revision from the current credentials file and schema, instead of
 * refusing because one already exists.
 *
 * Not an overwrite — revisions are immutable and append-only, so this appends.
 * It is the correct path for a schema change such as retiring a key that turned
 * out to have no reader: leaving the retired key in the active revision would
 * keep serving a value nothing consumes, and editing the old revision in place
 * would destroy the record of what was once active.
 */
const rewrite = process.argv.includes('--rewrite');

function unsetKeys(argv: string[]): Set<string> {
  const keys = new Set<string>();
  argv.forEach((arg, index) => {
    if (arg === '--unset' && argv[index + 1]) keys.add(argv[index + 1]!);
    else if (arg.startsWith('--unset=')) keys.add(arg.slice('--unset='.length));
  });
  return keys;
}

function main(): number {
  runMigrations(initDb(path.join(DATA_DIR, 'v2.db')));

  const sourceFile = hostCredentialsFile();
  const fromEnv = readDeclaredSettingsFromEnvFile(sourceFile);
  const proposed = normalizeSettings(fromEnv);
  const existing = getActiveSettings();

  console.log(
    `${sourceFile} supplies ${Object.keys(proposed).length} of ${SETTING_DEFINITIONS.length} declared settings`,
  );

  if (existing && !rewrite) {
    const declared = normalizeSettings(existing);
    const keys = new Set([...Object.keys(declared), ...Object.keys(proposed)]);
    const differing = [...keys].filter((key) => declared[key] !== proposed[key]).sort();
    console.log(`an active revision already exists; backfill will not overwrite it`);
    if (differing.length === 0) {
      console.log('the active revision and the credentials file agree on every declared key');
      return 0;
    }
    console.log(`${differing.length} key(s) differ between the active revision and the credentials file:`);
    for (const key of differing) {
      console.log(`  ${key}: revision=${String(declared[key])} env=${String(proposed[key])}`);
    }
    return 1;
  }

  if (Object.keys(proposed).length === 0) {
    console.error(`${sourceFile} supplies none of the declared settings; refusing to write an empty revision`);
    return 1;
  }

  const unset = unsetKeys(process.argv);
  const dropped = existing
    ? Object.keys(normalizeSettings(existing))
        .filter((key) => !(key in proposed) && !unset.has(key))
        .sort()
    : [];
  if (dropped.length > 0) {
    console.error(`the next revision would clear ${dropped.length} key(s) the active revision sets:`);
    for (const key of dropped) console.error(`  ${key}`);
    console.error(`add them to ${sourceFile}, or pass --unset <KEY> for each key to remove on purpose`);
    return 1;
  }

  if (!apply) {
    console.log('dry run; pass --apply to create and activate the first revision');
    for (const definition of SETTING_DEFINITIONS) {
      const value = proposed[definition.key];
      console.log(`  ${definition.key} [${definition.category}/${definition.activation}] = ${value ?? '(unset)'}`);
    }
    return 0;
  }

  if (rewrite && !apply) {
    console.log('dry run; pass --apply with --rewrite to append the next revision');
    return 0;
  }

  const operationId = crypto.randomUUID();
  const head = getInstallationConfigHead();
  const written = writeDesiredSettings({
    settings: proposed,
    actor: 'backfill-installation-settings',
    source: 'credentials-file',
    operationId,
    expectedDesiredRevisionId: head?.desired_revision_id ?? null,
    reason: rewrite
      ? 'Re-derived from the credentials file and the current key schema'
      : 'Initial backfill from the credentials file',
  });
  const activated = activateDesiredSettings({
    expectedDesiredRevisionId: written.revision.id,
    operationId,
  });

  console.log(
    `revision ${activated.revision.revision_number} (${activated.revision.id}) ${activated.outcome}, sha256=${activated.revision.config_sha256}`,
  );
  console.log('reader mode stays `legacy`; readers keep answering from the environment until a category is switched');
  return 0;
}

let code: number;
try {
  code = main();
} finally {
  closeDb();
}
process.exit(code);
