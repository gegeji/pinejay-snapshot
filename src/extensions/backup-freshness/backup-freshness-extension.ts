import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { startBackupFreshnessCheck, stopBackupFreshnessCheck } from './backup-freshness.js';
import { BACKUP_FRESHNESS_EVENT_KINDS } from './backup-freshness-event-kinds.js';

export const backupFreshnessHostExtension = defineHostExtension({
  id: 'backup-freshness',
  monitoring: true,
  setup(api) {
    api.registerEventKinds(BACKUP_FRESHNESS_EVENT_KINDS);
    api.registerService({
      name: 'freshness check',
      phase: 'background',
      failure: 'fail-start',
      enabled: ({ rehearsal }) => !rehearsal,
      start: () => startBackupFreshnessCheck(api.install.dataDir),
      stop: () => stopBackupFreshnessCheck(),
    });
  },
});
