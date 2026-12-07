import { log } from '../../shared/log.js';
import { composeHostExtensions } from './compose.js';
import {
  disabledExtensionWarnings,
  disabledMonitoringExtensions,
  readDisabledExtensions,
} from './disabled-extensions.js';
import { builtInHostExtensions } from '../../extensions/index.js';
import { installDisabledExtensions } from '../../shared/extension-host/installed-extensions.js';
import { installSessionRecordAdapters } from '../runtime-board/session-record-adapters.js';

export const builtInHostRegistrations = composeHostExtensions(builtInHostExtensions, {
  disabled: readDisabledExtensions(),
});
installDisabledExtensions(builtInHostRegistrations.disabled);
installSessionRecordAdapters(builtInHostRegistrations.transcriptRecordAdapters);
if (builtInHostRegistrations.disabled.length > 0) {
  log.info('Host extensions disabled by this installation', { disabled: builtInHostRegistrations.disabled });
}
const disabledMonitoring = disabledMonitoringExtensions(builtInHostExtensions, builtInHostRegistrations.disabled);
if (disabledMonitoring.length > 0) {
  log.warn('Monitoring extensions disabled; the problems they watch for will not be reported', {
    extensions: disabledMonitoring,
  });
}
for (const { id, warning } of disabledExtensionWarnings(builtInHostExtensions, builtInHostRegistrations.disabled)) {
  log.warn(warning, { extension: id });
}
