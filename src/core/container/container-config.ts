import fs from 'fs';
import path from 'path';

import { getAgentGroupImageTag } from '../../shared/db/agent-group-images.js';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import type { AgentGroup } from '../../shared/types.js';

export type {
  AdditionalMountConfig,
  ContainerConfig,
  HarnessPolicy,
  McpHttpServerConfig,
  McpServerConfig,
  McpStdioServerConfig,
} from '../../shared/groups-host/group-config-contract.js';
export { parseContainerConfig } from '../../shared/groups-host/group-config-contract.js';

import type { ContainerConfig } from '../../shared/groups-host/group-config-contract.js';
import { parseContainerConfig } from '../../shared/groups-host/group-config-contract.js';

import { applyRuntimeFields } from './spawn-config.js';

export function buildSpawnConfig(agentGroup: AgentGroup): ContainerConfig {
  const stored = getGroupConfig(agentGroup.id);
  if (!stored) throw new Error(`Group configuration not found for agent group: ${agentGroup.id}`);
  const config = parseContainerConfig({ ...stored });
  config.imageTag = getAgentGroupImageTag(agentGroup.id) ?? undefined;
  applyRuntimeFields(config, agentGroup);
  return config;
}

export const SESSION_CONTAINER_JSON = 'container.json';

export function writeSessionContainerConfig(sessionDirPath: string, config: ContainerConfig): void {
  fs.mkdirSync(sessionDirPath, { recursive: true });
  fs.writeFileSync(path.join(sessionDirPath, SESSION_CONTAINER_JSON), JSON.stringify(config, null, 2) + '\n');
}
