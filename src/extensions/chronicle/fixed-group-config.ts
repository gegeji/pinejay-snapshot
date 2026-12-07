import { randomUUID } from 'node:crypto';

import { getCurrentGroupConfigRevisionId } from '../../shared/groups-host/config-revisions.js';
import type { CliScope } from '../../shared/groups-host/group-config-contract.js';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import { saveGroupConfig, type GroupConfigPatch } from '../../shared/groups-host/group-config-save.js';

import { CHECK_ASSISTANT_MODEL } from './db/access-policy.js';
import { chronicleScheduledPrimaryDiffers, chronicleScheduledRuntimeRoutes } from './scheduled-model.js';

export interface ChronicleFixedConfig {
  assistantName: string;
  effort: string | null;
  cliScope: CliScope;
  enforceCliScope?: boolean;
}

function save(agentGroupId: string, patch: GroupConfigPatch, reason: string): void {
  saveGroupConfig({
    agentGroupId,
    patch,
    actor: 'chronicle-bootstrap',
    source: 'chronicle-bootstrap',
    reason,
    operationId: `chronicle-bootstrap:${agentGroupId}:${randomUUID()}`,
    expectedRevisionId: getCurrentGroupConfigRevisionId(agentGroupId),
  });
}

export function ensureChronicleScheduledConfig(agentGroupId: string, fixed: ChronicleFixedConfig): string[] {
  const config = getGroupConfig(agentGroupId);
  if (!config) {
    save(
      agentGroupId,
      {
        runtimeRoutes: chronicleScheduledRuntimeRoutes(),
        effort: fixed.effort,
        assistantName: fixed.assistantName,
        cliScope: fixed.cliScope,
        skills: 'all',
        mcpServers: {},
        packagesApt: ['sqlite3'],
        packagesNpm: [],
        additionalMounts: [],
      },
      'seed the fixed Chronicle backend configuration',
    );
    return ['seeded'];
  }
  const patch: GroupConfigPatch = {};
  if (chronicleScheduledPrimaryDiffers(config.runtimeRoutes)) patch.runtimeRoutes = chronicleScheduledRuntimeRoutes();
  if (fixed.effort !== null && config.effort == null) patch.effort = fixed.effort;
  if (fixed.enforceCliScope && config.cliScope !== fixed.cliScope) patch.cliScope = fixed.cliScope;
  const fields = Object.keys(patch);
  if (fields.length > 0) save(agentGroupId, patch, 'restore the fixed Chronicle backend configuration');
  return fields;
}

export const CHECK_ASSISTANT_TOOLS: readonly string[] = ['chronicle_query', 'chronicle_write'];

export function checkAssistantRuntimeRoutes() {
  return {
    defaultRoute: 'primary',
    routes: { primary: { channel: 'claude-oauth' as const, model: CHECK_ASSISTANT_MODEL } },
  };
}

export function ensureCheckAssistantConfig(agentGroupId: string, assistantName: string): string[] {
  const config = getGroupConfig(agentGroupId);
  const routes = checkAssistantRuntimeRoutes();
  if (!config) {
    save(
      agentGroupId,
      {
        runtimeRoutes: routes,
        effort: null,
        assistantName,
        cliScope: 'disabled',
        toolAccess: 'mcp-only',
        skills: [],
        mcpTools: [...CHECK_ASSISTANT_TOOLS],
        mcpServers: {},
        packagesApt: [],
        packagesNpm: [],
        additionalMounts: [],
      },
      'seed the fixed check assistant configuration',
    );
    return ['seeded'];
  }
  const patch: GroupConfigPatch = {};
  const primary = config.runtimeRoutes?.routes[config.runtimeRoutes.defaultRoute];
  if (
    !primary ||
    primary.channel !== 'claude-oauth' ||
    primary.model !== CHECK_ASSISTANT_MODEL ||
    Object.keys(config.runtimeRoutes?.routes ?? {}).length !== 1
  )
    patch.runtimeRoutes = routes;
  const tools = config.mcpTools;
  if (!tools || tools.length !== CHECK_ASSISTANT_TOOLS.length || CHECK_ASSISTANT_TOOLS.some((t) => !tools.includes(t)))
    patch.mcpTools = [...CHECK_ASSISTANT_TOOLS];
  if (config.cliScope !== 'disabled') patch.cliScope = 'disabled';
  if (config.toolAccess !== 'mcp-only') patch.toolAccess = 'mcp-only';
  if (config.skills === 'all' || config.skills.length > 0) patch.skills = [];
  if (Object.keys(config.mcpServers).length > 0) patch.mcpServers = {};
  if (config.additionalMounts.length > 0) patch.additionalMounts = [];
  const fields = Object.keys(patch);
  if (fields.length > 0) save(agentGroupId, patch, 'restore the fixed check assistant configuration');
  return fields;
}
