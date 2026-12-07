import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ensureInstallId } from '../src/shared/installation/install-id.js';
import {
  physicalPath,
  STORAGE_ROOTS_FORMAT_VERSION,
  storageActivationPath,
  storageRootsPath,
  storageRootsPreviousPath,
  type StorageRootsConfig,
  writeStorageRootsConfig,
} from '../src/shared/storage/roots-config.js';
import { loadStorageRoots } from '../src/shared/storage/roots.js';
import { emitStatus } from './status.js';

function statIfPresent(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

export function initializeStorage(
  dataRoot: string,
  options: { codeRoot?: string; home?: string; env?: NodeJS.ProcessEnv } = {},
): StorageRootsConfig {
  if (!path.isAbsolute(dataRoot)) throw new Error('--data-root must be an absolute path');
  const home = options.home ?? os.homedir();
  const codeRoot = physicalPath(options.codeRoot ?? process.cwd());
  const env = options.env ?? process.env;
  const root = path.resolve(dataRoot);

  for (const file of [storageRootsPath(home), storageRootsPreviousPath(home), storageActivationPath(home)]) {
    if (statIfPresent(file))
      throw new Error('Storage is already declared; use the existing installation or its migration procedure');
  }
  const existing = statIfPresent(root);
  if (existing && (!existing.isDirectory() || existing.isSymbolicLink() || fs.readdirSync(root).length !== 0)) {
    throw new Error('--data-root must be a new or empty directory, not existing installation data or a symbolic link');
  }
  const realRoot = physicalPath(root);
  if (contains(realRoot, codeRoot) || contains(codeRoot, realRoot)) {
    throw new Error('--data-root and the product checkout must be separate directories');
  }
  const configRoot = path.join(root, 'config');
  const stateRoot = path.join(root, 'state');
  const workspaceRoot = path.join(root, 'workspaces');
  const cacheRoot = path.join(root, 'cache');
  loadStorageRoots({ codeRoot, configRoot, stateRoot, workspaceRoot, cacheRoot, env: {}, home });
  if (env.NANOCLAW_CONFIG_ROOT && physicalPath(env.NANOCLAW_CONFIG_ROOT) !== physicalPath(configRoot)) {
    throw new Error('NANOCLAW_CONFIG_ROOT conflicts with --data-root; remove the override before first setup');
  }
  if (env.NANOCLAW_CODE_ROOT && physicalPath(env.NANOCLAW_CODE_ROOT) !== codeRoot) {
    throw new Error('NANOCLAW_CODE_ROOT points at another checkout; remove the override before first setup');
  }
  for (const name of ['data', 'cache']) {
    const legacy = path.join(codeRoot, name);
    const stat = statIfPresent(legacy);
    if (stat && (!stat.isDirectory() || fs.readdirSync(legacy).length !== 0)) {
      throw new Error('The checkout already contains runtime data; first setup does not migrate it');
    }
  }

  for (const dir of [root, configRoot, stateRoot, workspaceRoot, cacheRoot]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const installId = ensureInstallId(path.join(stateRoot, 'install-id'));
  return writeStorageRootsConfig(
    {
      formatVersion: STORAGE_ROOTS_FORMAT_VERSION,
      installId,
      codeRoot,
      configRoot,
      stateRoot,
      workspaceRoot,
      cacheRoot,
    },
    home,
    { createOnly: true },
  );
}

export async function run(args: string[]): Promise<void> {
  if (args.length !== 2 || args[0] !== '--data-root' || !args[1]) {
    throw new Error('Usage: pnpm exec tsx setup/index.ts --step storage --data-root <absolute-directory>');
  }
  const roots = initializeStorage(args[1]);
  emitStatus('STORAGE', {
    STATUS: 'success',
    INSTALL_ID: roots.installId,
    CODE_ROOT: roots.codeRoot,
    CONFIG_ROOT: roots.configRoot,
    STATE_ROOT: roots.stateRoot,
    WORKSPACE_ROOT: roots.workspaceRoot,
    CACHE_ROOT: roots.cacheRoot,
  });
}
