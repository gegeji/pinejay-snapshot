import path from 'node:path';

import { checkoutsServed, physicalPath, readStorageRootsConfig, type StorageRootsConfig } from './roots-config.js';
import { assertTestStorageRoots } from './test-guard.js';

let cached: StorageRootsConfig | null | undefined;

function recordedRoots(): StorageRootsConfig | null {
  cached ??= readStorageRootsConfig();
  return cached;
}

export function installDataDir(root: string): string {
  const declared = recordedRoots();
  if (declared && checkoutsServed(declared).includes(physicalPath(root))) {
    assertTestStorageRoots({ stateRoot: declared.stateRoot }, `installDataDir(${root})`);
    return path.resolve(declared.stateRoot);
  }
  return path.join(path.resolve(root), 'data');
}

export function servesDeclaredInstall(root: string): boolean {
  const declared = recordedRoots();
  return !!declared && checkoutsServed(declared).includes(physicalPath(root));
}

export function _testOnly_resetInstallPaths(): void {
  cached = undefined;
}
