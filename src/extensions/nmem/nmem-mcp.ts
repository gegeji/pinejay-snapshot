import type { ContainerConfig, McpHttpServerConfig } from '../../core/container/container-config.js';
import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import { nmemCapabilityAtLeast, resolveNmemPolicy } from './nmem-policy.js';
import type { Session } from '../../shared/types.js';

export const NMEM_MCP_SERVER_NAME = 'nowledge-mem';

export const NMEM_READ_TOOLS = ['memory_search', 'mem_fs', 'thread_search', 'read_context_bundle'] as const;

export const NMEM_CONTRIBUTE_TOOLS = ['memory_add', 'memory_update'] as const;
export const NMEM_WRITE_TOOLS = NMEM_CONTRIBUTE_TOOLS;

export function providerSupportsNmemMcp(provider: string | null | undefined): boolean {
  const normalized = (provider || 'codex').toLowerCase();
  return normalized === 'codex' || normalized === 'claude';
}

export function nmemMcpServerForProvider(provider: string | null | undefined): McpHttpServerConfig {
  return {
    type: 'streamableHttp',
    url: '${NMEM_API_URL}/mcp/',
    headers: {
      APP: nmemAppHeaderForProvider(provider),
      Authorization: 'Bearer ${NMEM_API_KEY}',
      'X-NMEM-API-Key': '${NMEM_API_KEY}',
    },
  };
}

export function applyDefaultNmemMcpServer(input: {
  containerConfig: ContainerConfig;
  session: Session;
  provider: string;
  settings: HostExtensionSettings;
}): boolean {
  if (input.settings.get('NMEM_MCP_ENABLED', { source: 'process' }) === '0') return false;
  if (!providerSupportsNmemMcp(input.provider)) return false;
  const policy = resolveNmemPolicy(input.session);
  input.containerConfig.nmemCapability = policy.capability;
  if (!input.containerConfig.mcpServers[NMEM_MCP_SERVER_NAME]) {
    input.containerConfig.mcpServers[NMEM_MCP_SERVER_NAME] = nmemMcpServerForProvider(input.provider);
  }

  input.containerConfig.mcpServerToolAllow = {
    ...(input.containerConfig.mcpServerToolAllow ?? {}),
    [NMEM_MCP_SERVER_NAME]: nmemCapabilityAtLeast(policy.capability, 'contribute')
      ? [...NMEM_READ_TOOLS, ...NMEM_CONTRIBUTE_TOOLS]
      : [...NMEM_READ_TOOLS],
  };
  return true;
}

function nmemAppHeaderForProvider(provider: string | null | undefined): string {
  const normalized = (provider || 'codex').toLowerCase();
  if (normalized === 'claude') return 'Claude';
  return 'Codex';
}
