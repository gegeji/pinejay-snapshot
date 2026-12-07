import { getAgentGroup, getAllAgentGroups } from '../../shared/db/agent-groups.js';
import { getAgentGroupImageTag } from '../../shared/db/agent-group-images.js';
import { isSupportedProtocolFamily, loadOutletRegistry, type ProtocolFamily } from '../../shared/db/api-routing.js';
import { getDb } from '../../shared/db/connection.js';
import type { AgentGroup } from '../../shared/types.js';
import type { ContainerConfig } from '../../shared/groups-host/group-config-contract.js';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import type { RuntimeRoutesConfig } from '../../shared/groups-host/runtime-routes.js';
import { getGroupConfigRevisionInfo } from '../../shared/groups-host/config-revisions.js';

type GroupConfigRevisionInfo = ReturnType<typeof getGroupConfigRevisionInfo>;

export interface GroupConfigMountView {
  hostPath: string;
  containerPath: string;
  readonly: boolean;
}

export interface GroupConfigContainerView {
  runtimeRoutes: RuntimeRoutesConfig | null;
  effort: string | null;
  imageTag: string | null;
  assistantName: string | null;
  maxMessagesPerPrompt: number | null;
  cliScope: string;
  skills: string[] | 'all';
  mcpTools: string[] | null;
  mcpServers: Record<string, unknown>;
  packagesApt: string[];
  packagesNpm: string[];
  additionalMounts: GroupConfigMountView[];
}

export interface GroupConfigFlagsView {
  skillUsageRetentionDays: number | null;
  agentlyMailEnabled: boolean;
}

export interface GroupConfigView {
  agentGroupId: string;
  name: string;
  folder: string;
  hasConfigRow: boolean;
  updatedAt: string | null;
  container: GroupConfigContainerView;
  flags: GroupConfigFlagsView;
  archivedAt: string | null;
  revision: GroupConfigRevisionInfo;
}

function toBool(v: number | undefined, dflt: boolean): boolean {
  if (v === undefined) return dflt;
  return v !== 0;
}

function containerView(config: ContainerConfig | null, imageTag: string | null): GroupConfigContainerView {
  return {
    runtimeRoutes: config?.runtimeRoutes ?? null,
    effort: config?.effort ?? null,
    imageTag,
    assistantName: config?.assistantName ?? null,
    maxMessagesPerPrompt: config?.maxMessagesPerPrompt ?? null,
    cliScope: config?.cliScope ?? 'group',
    skills: config?.skills ?? 'all',
    mcpTools: config?.mcpTools ?? null,
    mcpServers: (config?.mcpServers ?? {}) as Record<string, unknown>,
    packagesApt: config?.packages.apt ?? [],
    packagesNpm: config?.packages.npm ?? [],
    additionalMounts: (config?.additionalMounts ?? [])
      .filter((m) => typeof m?.hostPath === 'string')
      .map((m) => ({
        hostPath: String(m.hostPath),
        containerPath: typeof m.containerPath === 'string' ? m.containerPath : '',
        readonly: m.readonly !== false,
      })),
  };
}

function flagsView(group: AgentGroup): GroupConfigFlagsView {
  return {
    skillUsageRetentionDays: group.skill_usage_retention_days ?? null,
    agentlyMailEnabled: toBool(group.agently_mail_enabled, false),
  };
}

export function buildGroupConfigView(group: AgentGroup, config: ContainerConfig | null): GroupConfigView {
  const revision = getGroupConfigRevisionInfo(group.id);
  return {
    agentGroupId: group.id,
    name: group.name,
    folder: group.folder,
    hasConfigRow: config !== null,
    updatedAt: revision.savedAt,
    container: containerView(config, getAgentGroupImageTag(group.id)),
    flags: flagsView(group),
    archivedAt: group.archived_at ?? null,
    revision,
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export const MCP_REDACTED = '<redacted>';

const ENV_REFERENCE_RE = /^\$\{[A-Z_][A-Z0-9_]*\}$/;

export function isEnvReference(value: string): boolean {
  return ENV_REFERENCE_RE.test(value);
}

export function mcpSecretMaps(entry: unknown): Array<['env' | 'headers', Record<string, unknown>]> {
  if (!isRecord(entry)) return [];
  const maps: Array<['env' | 'headers', Record<string, unknown>]> = [];
  if (isRecord(entry.env)) maps.push(['env', entry.env]);
  if (isRecord(entry.headers)) maps.push(['headers', entry.headers]);
  return maps;
}

export function redactMcpServers(servers: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(servers)) {
    if (!isRecord(entry)) {
      out[name] = entry;
      continue;
    }
    const copy: Record<string, unknown> = { ...entry };
    for (const [key, map] of mcpSecretMaps(entry)) {
      copy[key] = Object.fromEntries(
        Object.entries(map).map(([k, v]) => [k, typeof v === 'string' && !isEnvReference(v) ? MCP_REDACTED : v]),
      );
    }
    out[name] = copy;
  }
  return out;
}

export function redactGroupConfigView(view: GroupConfigView): GroupConfigView {
  return { ...view, container: { ...view.container, mcpServers: redactMcpServers(view.container.mcpServers) } };
}

export interface GroupConfigOutlet {
  id: string;
  protocolFamily: ProtocolFamily;
}

const CLAUDE_OAUTH_OUTLET = 'claude-oauth';

export function listRouteOutlets(): GroupConfigOutlet[] {
  return [...loadOutletRegistry(getDb()).outlets.values()]
    .filter((outlet) => outlet.id !== CLAUDE_OAUTH_OUTLET && isSupportedProtocolFamily(outlet.protocolFamily))
    .map((outlet) => ({ id: outlet.id, protocolFamily: outlet.protocolFamily }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function queryGroupConfigs(): { groups: GroupConfigView[]; outlets: GroupConfigOutlet[] } {
  const groups = getAllAgentGroups();
  return { groups: groups.map((g) => buildGroupConfigView(g, getGroupConfig(g.id))), outlets: listRouteOutlets() };
}

export function queryGroupConfig(agentGroupId: string): GroupConfigView | null {
  const group = getAgentGroup(agentGroupId);
  if (!group) return null;
  return buildGroupConfigView(group, getGroupConfig(agentGroupId));
}
