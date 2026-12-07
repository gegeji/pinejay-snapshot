import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { rehearsalRoots } from '../runtime/rehearsal-mode.js';
import { type StorageRootsConfig, readStorageRootsConfig, storageHomeDir } from './roots-config.js';
import { assertTestStorageRoots } from './test-guard.js';

export type StorageRootName = 'code' | 'config' | 'state' | 'workspace' | 'cache';

export interface StorageRoots {
  codeRoot: string;
  configRoot: string;
  stateRoot: string;
  workspaceRoot: string;
  cacheRoot: string;
}

export function defaultConfigRoot(home: string = os.homedir()): string {
  return path.join(storageHomeDir(home), 'config');
}

export function checkoutRuntimeDefaults(codeRoot: string): {
  stateRoot: string;
  workspaceRoot: string;
  cacheRoot: string;
} {
  return {
    stateRoot: path.join(codeRoot, 'data'),
    workspaceRoot: path.join(codeRoot, 'groups'),
    cacheRoot: path.join(codeRoot, 'cache'),
  };
}

function realpathAllowingMissing(target: string): string {
  let current = path.resolve(target);
  const trailing: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...trailing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export class StorageRootError extends Error {
  readonly name = 'StorageRootError';
}

export function loadStorageRoots(
  options: {
    codeRoot?: string;
    configRoot?: string;
    stateRoot?: string;
    workspaceRoot?: string;
    cacheRoot?: string;
    env?: NodeJS.ProcessEnv;
    home?: string;
    rootsConfig?: StorageRootsConfig | null;
  } = {},
): StorageRoots {
  const env = options.env ?? process.env;
  const fromFile = options.rootsConfig ?? readStorageRootsConfig(options.home);
  const codeRoot = path.resolve(options.codeRoot ?? env.NANOCLAW_CODE_ROOT ?? process.cwd());
  const rehearsalConfig =
    options.rootsConfig !== undefined
      ? options.rootsConfig?.mode === 'rehearsal'
        ? options.rootsConfig.configRoot
        : undefined
      : rehearsalRoots()?.configRoot;
  const configRoot = path.resolve(
    options.configRoot ??
      rehearsalConfig ??
      env.NANOCLAW_CONFIG_ROOT ??
      fromFile?.configRoot ??
      defaultConfigRoot(options.home ?? os.homedir()),
  );

  const realCode = realpathAllowingMissing(codeRoot);
  const realConfig = realpathAllowingMissing(configRoot);

  if (isWithin(realCode, realConfig)) {
    throw new StorageRootError(
      `Config root must live outside the product checkout, but ${configRoot} resolves to ${realConfig}, inside ${realCode}. ` +
        'Long-term text kept inside the checkout is what makes the source tree go dirty when an agent edits a rule.',
    );
  }
  if (isWithin(realConfig, realCode)) {
    throw new StorageRootError(
      `Product checkout must live outside the config root, but ${codeRoot} resolves to ${realCode}, inside ${realConfig}.`,
    );
  }

  const fallback = checkoutRuntimeDefaults(codeRoot);
  const stateRoot = path.resolve(options.stateRoot ?? fromFile?.stateRoot ?? fallback.stateRoot);
  const workspaceRoot = path.resolve(options.workspaceRoot ?? fromFile?.workspaceRoot ?? fallback.workspaceRoot);
  const cacheRoot = path.resolve(options.cacheRoot ?? fromFile?.cacheRoot ?? fallback.cacheRoot);

  return Object.freeze({ codeRoot, configRoot, stateRoot, workspaceRoot, cacheRoot });
}

export function resolveStoragePath(roots: StorageRoots, root: StorageRootName, relativePath: string): string {
  if (path.isAbsolute(relativePath)) {
    throw new StorageRootError(`resolveStoragePath expects a relative path, received ${relativePath}`);
  }
  const base = {
    code: roots.codeRoot,
    config: roots.configRoot,
    state: roots.stateRoot,
    workspace: roots.workspaceRoot,
    cache: roots.cacheRoot,
  }[root];
  const resolved = path.resolve(base, relativePath);
  if (!isWithin(path.resolve(base), resolved)) {
    throw new StorageRootError(`Path ${relativePath} escapes the ${root} root`);
  }
  return resolved;
}

let cachedRoots: StorageRoots | null = null;

export function storageRoots(): StorageRoots {
  if (!cachedRoots) {
    const roots = loadStorageRoots();
    const { configRoot, stateRoot, workspaceRoot, cacheRoot } = roots;
    assertTestStorageRoots({ configRoot, stateRoot, workspaceRoot, cacheRoot }, 'storageRoots()');
    cachedRoots = roots;
  }
  return cachedRoots;
}

export function _testOnly_resetStorageRoots(): void {
  cachedRoots = null;
}
