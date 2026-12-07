import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { nmemCliDriftSettings, startNmemCliDriftGuard, stopNmemCliDriftGuard } from './cli-drift.js';
import { assertNmemEndpointValid, createNmemContainerConfig } from './container-config.js';
import { nmemServerContainer, nmemSettings } from './host-context.js';
import { nmemSettingsCommands } from './cli-settings.js';
import { memoryActivityBoardRoute } from './memory-activity.js';
import { nmemWorkingMemoryHook } from './nmem-context.js';
import { createNmemContainerService } from './nmem-outlet.js';
import { nmemSweepPhaseContribution } from './sweep-phases.js';
import { startNmemUpdateNotifier, stopNmemUpdateNotifier } from './update-notifier.js';
import { NMEM_EVENT_KINDS } from './event-kinds.js';
import { log } from '../../shared/log.js';

export const nmemHostExtension = defineHostExtension({
  id: 'nmem',
  setup(api) {
    api.registerEventKinds(NMEM_EVENT_KINDS);
    for (const command of nmemSettingsCommands) api.registerCliCommand(command);
    nmemSettings.set(api.settings);
    api.on('before_wake', nmemWorkingMemoryHook);
    api.addSweepPhases(nmemSweepPhaseContribution);
    api.contributeContainerConfig(createNmemContainerConfig(api.settings));
    api.registerContainerService(createNmemContainerService(api.settings));
    api.registerBoardRoute(memoryActivityBoardRoute);
    api.registerService({
      name: 'endpoint check',
      phase: 'prepare',
      failure: 'degrade',
      start: () => assertNmemEndpointValid(api.settings),
    });
    api.registerService({
      name: 'CLI drift guard',
      phase: 'background',
      failure: 'fail-start',
      enabled: ({ rehearsal }) => !rehearsal,
      start: () => startNmemCliDriftGuard(nmemCliDriftSettings(api.settings)),
      stop: () => stopNmemCliDriftGuard(),
    });
    api.registerService({
      name: 'update notifier',
      phase: 'background',
      failure: 'fail-start',
      enabled: ({ rehearsal }) => {
        if (rehearsal) return false;
        if (api.isExtensionEnabled('ops-alerts')) return true;
        log.info('nmem update notifier off: the ops-alerts extension is disabled');
        return false;
      },
      start: () =>
        startNmemUpdateNotifier({ dataDir: api.install.dataDir, serverContainer: nmemServerContainer(api.settings) }),
      stop: () => stopNmemUpdateNotifier(),
    });
  },
});
