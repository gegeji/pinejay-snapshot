import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import type { ContainerConfigContribution, ContainerEnvEntry } from '../../shared/contracts/host-service.js';
import { log } from '../../shared/log.js';
import { isRehearsalMode } from '../../shared/runtime/rehearsal-mode.js';
import { applyDefaultNmemMcpServer } from './nmem-mcp.js';

export class NmemEndpointNotConfiguredError extends Error {
  constructor() {
    super('NMEM_API_URL is not configured; set it (and NMEM_API_KEY) in the installation credentials.env');
    this.name = 'NmemEndpointNotConfiguredError';
  }
}

export function nmemConfiguredEndpoint(
  settings: HostExtensionSettings,
): { url: string; apiKey: string | undefined } | null {
  if (isRehearsalMode()) return null;
  const url = settings.get('NMEM_API_URL')?.trim();
  if (!url) return null;
  return { url: url.replace(/\/+$/, ''), apiKey: settings.get('NMEM_API_KEY') };
}

export function assertNmemEndpointValid(settings: HostExtensionSettings): void {
  const url = nmemConfiguredEndpoint(settings)?.url;
  if (url === undefined) return;
  let parsed: URL | null = null;
  try {
    parsed = new URL(url);
  } catch {}
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new Error(`NMEM_API_URL is not a valid http(s) URL: ${JSON.stringify(url)}`);
  }
}

export function createNmemContainerConfig(settings: HostExtensionSettings): ContainerConfigContribution {
  return {
    name: 'memory server',
    mcpServers: ({ session, provider, sharedDataAllowed, config }) => {
      if (!sharedDataAllowed) return;
      try {
        applyDefaultNmemMcpServer({ containerConfig: config, session, provider, settings });
      } catch (err) {
        log.warn('nmem-mcp: default injection failed (continuing spawn)', { sessionId: session.id, err });
      }
    },
    env: ({ config }): ContainerEnvEntry[] =>
      config.nmemCapability ? [{ name: 'NANOCLAW_NMEM_CAPABILITY', value: config.nmemCapability, forward: true }] : [],
  };
}
