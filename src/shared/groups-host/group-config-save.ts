import { getDb } from '../db/connection.js';

import {
  getCurrentGroupConfig,
  getCurrentGroupConfigRevisionId,
  GroupConfigConflictError,
  writeGroupConfig,
} from './config-revisions.js';
import {
  normalizeStoredGroupConfig,
  type AdditionalMountConfig,
  type CliScope,
  type DestinationScope,
  type HarnessPolicy,
  type ContainerConfig,
  type McpServerConfig,
} from './group-config-contract.js';
import { parseRuntimeRoutesConfig, type RuntimeRoutesConfig } from './runtime-routes.js';

export interface GroupConfigPatch {
  runtimeRoutes?: RuntimeRoutesConfig;
  effort?: string | null;
  assistantName?: string | null;
  maxMessagesPerPrompt?: number | null;
  skills?: string[] | 'all';
  mcpTools?: string[] | null;
  mcpServers?: Record<string, McpServerConfig>;
  packagesApt?: string[];
  packagesNpm?: string[];
  additionalMounts?: AdditionalMountConfig[];
  cliScope?: CliScope;
  urlPrefetch?: boolean | null;
  harnessPolicy?: HarnessPolicy | null;
  turnInactivityTimeoutMs?: number | null;
  codexTurnTimeoutMs?: number | null;
  toolAccess?: 'none' | 'mcp-only' | null;
  destinationScope?: DestinationScope | null;
}

export interface SaveGroupConfigInput {
  agentGroupId: string;
  patch: GroupConfigPatch;
  actor: string;
  source: string;
  reason: string;
  operationId: string;
  expectedRevisionId: string | null;
}

export interface SaveGroupConfigResult {
  outcome: 'created' | 'replayed' | 'unchanged';
  revisionId: string | null;
  revisionNumber: number | null;
}

export function hasConfigFields(patch: GroupConfigPatch): boolean {
  return Object.values(patch).some((value) => value !== undefined);
}

function applyPatch(current: ContainerConfig, patch: GroupConfigPatch): ContainerConfig {
  const next: ContainerConfig = { ...current, packages: { ...current.packages } };
  if (patch.runtimeRoutes !== undefined) next.runtimeRoutes = parseRuntimeRoutesConfig(patch.runtimeRoutes);
  if (patch.effort !== undefined) next.effort = patch.effort ?? undefined;
  if (patch.assistantName !== undefined) next.assistantName = patch.assistantName ?? undefined;
  if (patch.maxMessagesPerPrompt !== undefined) next.maxMessagesPerPrompt = patch.maxMessagesPerPrompt ?? undefined;
  if (patch.skills !== undefined) next.skills = patch.skills;
  if (patch.mcpTools !== undefined) next.mcpTools = patch.mcpTools ?? undefined;
  if (patch.mcpServers !== undefined) next.mcpServers = patch.mcpServers;
  if (patch.packagesApt !== undefined) next.packages.apt = patch.packagesApt;
  if (patch.packagesNpm !== undefined) next.packages.npm = patch.packagesNpm;
  if (patch.additionalMounts !== undefined) next.additionalMounts = patch.additionalMounts;
  if (patch.cliScope !== undefined) next.cliScope = patch.cliScope;
  if (patch.urlPrefetch !== undefined) next.urlPrefetch = patch.urlPrefetch ?? undefined;
  if (patch.harnessPolicy !== undefined) next.harnessPolicy = patch.harnessPolicy ?? undefined;
  if (patch.turnInactivityTimeoutMs !== undefined)
    next.turnInactivityTimeoutMs = patch.turnInactivityTimeoutMs ?? undefined;
  if (patch.codexTurnTimeoutMs !== undefined) next.codexTurnTimeoutMs = patch.codexTurnTimeoutMs ?? undefined;
  if (patch.toolAccess !== undefined) next.toolAccess = patch.toolAccess ?? undefined;
  if (patch.destinationScope !== undefined) next.destinationScope = patch.destinationScope ?? undefined;
  return next;
}

function clearOrphanPins(agentGroupId: string, config: ContainerConfig): void {
  const ids = Object.keys(config.runtimeRoutes?.routes ?? {});
  const placeholders = ids.map(() => '?').join(', ');
  getDb()
    .prepare(
      `UPDATE sessions SET runtime_route_id = NULL
        WHERE agent_group_id = ? AND runtime_route_id IS NOT NULL
        ${ids.length > 0 ? `AND runtime_route_id NOT IN (${placeholders})` : ''}`,
    )
    .run(agentGroupId, ...ids);
}

export function saveGroupConfig(input: SaveGroupConfigInput): SaveGroupConfigResult {
  const { agentGroupId, patch } = input;
  if (!hasConfigFields(patch)) return { outcome: 'unchanged', revisionId: null, revisionNumber: null };
  const current = getCurrentGroupConfig(agentGroupId)?.config ?? normalizeStoredGroupConfig({});
  const written = writeGroupConfig({
    agentGroupId,
    config: applyPatch(current, patch),
    actor: input.actor,
    source: input.source,
    reason: input.reason,
    operationId: input.operationId,
    expectedRevisionId: input.expectedRevisionId,
    alsoInTransaction: (config) => clearOrphanPins(agentGroupId, config),
  });
  return {
    outcome: written.outcome,
    revisionId: written.revision.id,
    revisionNumber: written.revision.revision_number,
  };
}

export function writeGroupHostFieldsGuarded(
  agentGroupId: string,
  expectedRevisionId: string | null | undefined,
  write: () => void,
): void {
  getDb()
    .transaction(() => {
      if (expectedRevisionId !== undefined) {
        const current = getCurrentGroupConfigRevisionId(agentGroupId);
        if (current !== expectedRevisionId)
          throw new GroupConfigConflictError(
            'stale-revision',
            `current revision is ${String(current)}, caller expected ${String(expectedRevisionId)}`,
          );
      }
      write();
    })
    .immediate();
}
