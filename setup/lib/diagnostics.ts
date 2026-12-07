import path from 'path';

import { DATA_DIR } from '../../src/shared/config.js';
import { ensureInstallId, readRequiredInstallId } from '../../src/shared/installation/install-id.js';

const INSTALL_ID_PATH = path.join(DATA_DIR, 'install-id');

let cached: string | null = null;

export function installId(): string {
  if (cached !== null) {
    const current = readRequiredInstallId(INSTALL_ID_PATH);
    if (current !== cached) {
      throw new Error('NanoClaw install id changed while setup was running');
    }
    return cached;
  }
  cached = ensureInstallId(INSTALL_ID_PATH);
  return cached;
}

export function emit(_event: string, _props: Record<string, string | number | boolean | undefined> = {}): void {
  installId();
}
