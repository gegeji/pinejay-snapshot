import path from 'path';

import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import { extensionSlot } from '../../shared/contracts/host-install.js';

export interface EudicSources {
  readonly exportCsv: string;
  exportDir(): string;
  readonly eslIndexDb: string;
  home(): string;
}

export function eudicSourcesFrom(settings: HostExtensionSettings): EudicSources {
  const home = (): string => settings.get('HOME', { source: 'process' }) || '';
  return {
    exportCsv: settings.get('EUDIC_EXPORT_CSV') || '',
    exportDir() {
      const fromEnv = settings.get('EUDIC_EXPORT_DIR');
      if (fromEnv) return fromEnv;
      const dir = home();
      return dir ? path.join(dir, 'Documents') : '';
    },
    eslIndexDb: settings.get('ESL_INDEX_DB') || '',
    home,
  };
}

export const eudicHost = extensionSlot<EudicSources>('eudic');
