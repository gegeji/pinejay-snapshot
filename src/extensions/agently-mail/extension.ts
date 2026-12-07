import fs from 'node:fs';

import { runSidecarContainer } from '../../core/container/sidecar-container.js';
import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { AGENTLY_MAIL_PATH_PREFIX, createAgentlyMailHandler, type AgentlyRunner } from './service.js';
import { agentlyHostDir, agentlySidecarSpec } from './sidecar.js';

const AGENTLY_SIDECAR_TIMEOUT_MS = 60_000;
const AGENTLY_SIDECAR_OUTPUT_MAX_BYTES = 1024 * 1024;

export function agentlyMailEnabledFor(agentGroupId: string): boolean {
  return getAgentGroup(agentGroupId)?.agently_mail_enabled === 1;
}

function sidecarRunner(dataDir: string): AgentlyRunner {
  return (args) => {
    const hostDir = agentlyHostDir(dataDir);
    fs.mkdirSync(hostDir, { recursive: true });
    return runSidecarContainer(agentlySidecarSpec(hostDir, args), {
      timeoutMs: AGENTLY_SIDECAR_TIMEOUT_MS,
      maxOutputBytes: AGENTLY_SIDECAR_OUTPUT_MAX_BYTES,
    });
  };
}

export const agentlyMailHostExtension = defineHostExtension({
  id: 'agently-mail',
  setup(api) {
    api.registerContainerService({
      name: 'agently mail',
      pathPrefix: AGENTLY_MAIL_PATH_PREFIX,
      urlEnv: 'NANOCLAW_HOST_AGENTLY_MAIL_URL',
      bearerEnv: 'NANOCLAW_HOST_SERVICE_BEARER',
      matchesAgentGroup: agentlyMailEnabledFor,
      createHandler: ({ resolveBearerIdentity }) =>
        createAgentlyMailHandler({ resolveBearerIdentity, run: sidecarRunner(api.install.dataDir) }),
    });
  },
});
