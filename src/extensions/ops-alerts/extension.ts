import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { opsAlertsHost } from './host-context.js';
import { armOpsAlertsWatermark, startOpsAlerts, stopOpsAlerts } from './index.js';
import { opsAlertsApprovalContribution } from './silence.js';
import { opsAlertSilenceCallback } from './silence-callback.js';

export const opsAlertsHostExtension = defineHostExtension({
  id: 'ops-alerts',
  monitoring: true,
  setup(api) {
    opsAlertsHost.set(api.install);
    api.addApprovalActions(opsAlertsApprovalContribution);
    api.registerChannelCallback(opsAlertSilenceCallback);
    api.registerService({
      name: 'scan watermark',
      phase: 'prepare',
      failure: 'fail-start',
      start: () => armOpsAlertsWatermark(),
    });
    api.registerService({
      name: 'admin alerts',
      phase: 'background',
      failure: 'fail-start',
      start: () => startOpsAlerts(),
      stop: () => stopOpsAlerts(),
    });
  },
});
