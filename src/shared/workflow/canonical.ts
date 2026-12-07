import path from 'node:path';

import { readStorageRootsConfig } from '../storage/roots-config.js';

export interface CanonicalCheckoutDependencies {
  platform?: NodeJS.Platform;
  readDeclaredCodeRoot?: () => string | null;
}

export function resolveCanonicalCheckout(dependencies: CanonicalCheckoutDependencies = {}): string | null {
  const declared = (dependencies.readDeclaredCodeRoot ?? (() => readStorageRootsConfig()?.codeRoot ?? null))();
  if (declared) return path.resolve(declared);
  return null;
}
