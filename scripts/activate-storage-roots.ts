#!/usr/bin/env tsx
/**
 * Point the machine-local roots file at the external location. Removing
 * `~/.config/nanoclaw/storage-roots.json` returns the installation to reading
 * the checkout; the activation marker is a separate later step.
 *
 *   pnpm exec tsx scripts/activate-storage-roots.ts            # report
 *   pnpm exec tsx scripts/activate-storage-roots.ts --apply
 *   pnpm exec tsx scripts/activate-storage-roots.ts --revert
 */
import { DATA_DIR } from '../src/shared/config.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import {
  STORAGE_ROOTS_FORMAT_VERSION,
  readStorageRootsConfig,
  storageRootsPath,
  storageHomeDir,
  writeStorageRootsConfig,
} from '../src/shared/storage/roots-config.js';

const checkout = path.resolve(import.meta.dirname, '..');
const home = os.homedir();
const external = storageHomeDir(home);

const proposed = {
  formatVersion: STORAGE_ROOTS_FORMAT_VERSION,
  installId: fs.readFileSync(path.join(DATA_DIR, 'install-id'), 'utf8').trim(),
  codeRoot: checkout,
  configRoot: path.join(external, 'config'),
  stateRoot: path.join(external, 'state'),
  workspaceRoot: path.join(external, 'workspaces'),
  cacheRoot: path.join(external, 'cache'),
};

if (process.argv.includes('--revert')) {
  fs.rmSync(storageRootsPath(home), { force: true });
  console.log('removed the roots file; the installation falls back to the checkout');
  process.exit(0);
}

if (!process.argv.includes('--apply')) {
  console.log('dry run; pass --apply to write');
  console.log(JSON.stringify(proposed, null, 2));
  console.log(`current: ${readStorageRootsConfig(home) ? 'configured' : '(none — using checkout defaults)'}`);
  process.exit(0);
}

for (const dir of [proposed.stateRoot, proposed.workspaceRoot]) {
  if (!fs.existsSync(dir) || fs.readdirSync(dir).length === 0) {
    console.error(`refusing: ${dir} is missing or empty; run storage-migrate --copy first`);
    process.exit(2);
  }
}

const written = writeStorageRootsConfig(proposed, home);
console.log(`wrote ${storageRootsPath(home)}`);
console.log(`configHash=${written.configHash}`);
console.log('revert with: pnpm exec tsx scripts/activate-storage-roots.ts --revert');
