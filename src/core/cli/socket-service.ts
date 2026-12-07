import type { HostService } from '../../shared/contracts/host-service.js';
import { log } from '../../shared/log.js';
import type { RegisteredHostService } from '../extension-runtime/host-services.js';
import { cliSocketPath } from './socket-client.js';
import { startCliServer, type CliServerHandle } from './socket-server.js';

const CLI_COMMAND_DRAIN_TIMEOUT_MS = 5_000;
const CLI_STOP_TIMEOUT_MS = 6_000;

export function cliSocketHostService(dataDir: string): RegisteredHostService {
  const service: HostService<CliServerHandle> = {
    name: 'command socket',
    phase: 'ingress',
    failure: 'fail-start',
    stopTimeoutMs: CLI_STOP_TIMEOUT_MS,
    start: async () => {
      const server = await startCliServer(cliSocketPath(dataDir));
      log.info('ncl CLI server started');
      return server;
    },
    seal: (server) => void server.stop().catch(() => undefined),
    stop: async (server) => {
      const result = await server.stop({ timeoutMs: CLI_COMMAND_DRAIN_TIMEOUT_MS });
      const clean = !result.timedOut && result.pendingCommandCount === 0 && result.forcedSocketCount === 0;
      if (!clean) log.warn('ncl CLI shutdown forced accepted work to stop', { ...result });
      return clean;
    },
  };
  return { extensionId: 'core', service: service as unknown as HostService<unknown> };
}
