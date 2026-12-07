import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { startHostSelfProbe, stopHostSelfProbe } from './host-self-probe.js';
import { HOST_SELF_PROBE_EVENT_KINDS } from './host-self-probe-event-kinds.js';

export const hostSelfProbeHostExtension = defineHostExtension({
  id: 'host-self-probe',
  monitoring: true,
  setup(api) {
    api.registerEventKinds(HOST_SELF_PROBE_EVENT_KINDS);
    api.registerService({
      name: 'listener probe',
      phase: 'background',
      failure: 'fail-start',
      enabled: ({ probeTargets }) => (probeTargets?.() ?? []).length > 0,
      start: ({ probeTargets }) => startHostSelfProbe([...(probeTargets?.() ?? [])]),
      stop: () => stopHostSelfProbe(),
    });
  },
});
