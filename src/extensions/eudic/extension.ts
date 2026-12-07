import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { log } from '../../shared/log.js';
import { eudicHost, eudicSourcesFrom } from './host-context.js';
import { importNewestEudicExport } from './store.js';

export const eudicHostExtension = defineHostExtension({
  id: 'eudic',
  setup(api) {
    eudicHost.set(eudicSourcesFrom(api.settings));
    api.registerService({
      name: 'export import',
      phase: 'prepare',
      failure: 'degrade',
      enabled: ({ rehearsal }) => !rehearsal,
      start: () => {
        try {
          const eudicImport = importNewestEudicExport();
          if (eudicImport.imported || eudicImport.sourceRemoved) log.info('Eudic snapshot ready', eudicImport);
        } catch (err) {
          log.error('Eudic snapshot import failed; retaining the source CSV', { err });
        }
      },
    });
  },
});
