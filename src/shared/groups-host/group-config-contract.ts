import type { NmemCapability } from '../../extensions/nmem/nmem-policy.js';
import type { RuntimeRoutesConfig } from './runtime-routes.js';

export interface McpStdioServerConfig {
  type?: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  instructions?: string;
}

export interface McpHttpServerConfig {
  type: 'http' | 'streamableHttp';
  url: string;
  headers?: Record<string, string>;
  instructions?: string;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

const SECRET_QUERY_KEY_RE =
  /(^|[_.-])(o?auth(orization)?|(auth|access|api|session|id)?[_-]?token|secret|passw(or)?d|pwd|api[_-]?key|private[_-]?key|credentials?|bearer|jwt|sig(nature)?)([_.-]|$)/i;

const CAMEL_SPLIT_RE = /([a-z0-9])([A-Z])/g;

const MCP_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function isStringRecord(v: unknown): v is Record<string, string> {
  return isPlainObject(v) && Object.values(v).every((x) => typeof x === 'string');
}

export function validateMcpServerConfig(name: string, entry: unknown): string | null {
  if (!MCP_SERVER_NAME_RE.test(name)) {
    return `mcpServers server name must be 1-64 characters of letters, digits, "_" or "-": "${name}"`;
  }
  if (!isPlainObject(entry)) return `mcpServers["${name}"] must be an object`;

  const type = entry.type;
  if (type === 'http' || type === 'streamableHttp' || type === 'streamable-http') {
    if (typeof entry.url !== 'string' || entry.url === '') return `mcpServers["${name}"] http server needs a url`;
    if (entry.headers !== undefined && !isStringRecord(entry.headers)) {
      return `mcpServers["${name}"].headers must be string→string`;
    }
    let parsed: URL;
    try {
      parsed = new URL(entry.url);
    } catch {
      return `mcpServers["${name}"].url must be a valid HTTP(S) URL`;
    }
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(parsed.hostname))) {
      return `mcpServers["${name}"].url must use HTTPS (plain HTTP is allowed only for ${[...LOOPBACK_HOSTNAMES].join(', ')})`;
    }
    if (parsed.username || parsed.password || parsed.hash) {
      return `mcpServers["${name}"].url must not contain credentials or a fragment`;
    }
    for (const key of parsed.searchParams.keys()) {
      if (SECRET_QUERY_KEY_RE.test(key.replace(CAMEL_SPLIT_RE, '$1_$2'))) {
        return `mcpServers["${name}"].url query parameter "${key}" looks like a credential`;
      }
    }
    return null;
  }

  if (type !== undefined && type !== 'stdio') return `mcpServers["${name}"].type is not a known transport`;
  if (typeof entry.command !== 'string' || entry.command === '') {
    return `mcpServers["${name}"] stdio server needs a command`;
  }
  if (entry.args !== undefined && !isStringArray(entry.args)) return `mcpServers["${name}"].args must be a string[]`;
  if (entry.env !== undefined) {
    if (!isStringRecord(entry.env)) return `mcpServers["${name}"].env must be string→string`;
    for (const key of Object.keys(entry.env)) {
      if (!ENV_KEY_RE.test(key)) {
        return `mcpServers["${name}"].env key "${key}" must be a valid environment variable name`;
      }
    }
  }
  return null;
}

export interface AdditionalMountConfig {
  hostPath: string;
  containerPath: string;
  readonly?: boolean;
}

export interface HarnessPolicy {
  contextBudget?: {
    softTokens?: number;
    hardTokens?: number;
    compression?: 'manual' | 'structured' | 'provider-default';
  };
  verification?: {
    mode?: 'strict' | 'balanced' | 'off';
    triggers?: string[];
  };
  recording?: {
    mode?: 'deterministic' | 'llm';
  };
}

export const EFFORT_VALUES: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

export type CliScope = 'disabled' | 'group' | 'global';

export type DestinationScope = 'group' | 'origin';

export interface ContainerConfig {
  cliScope?: CliScope;
  mcpServers: Record<string, McpServerConfig>;
  nmemCapability?: NmemCapability;
  packages: { apt: string[]; npm: string[] };
  imageTag?: string;
  additionalMounts: AdditionalMountConfig[];
  skills: string[] | 'all';
  mcpTools?: string[];
  provider?: string;
  groupName?: string;
  assistantName?: string;
  agentGroupId?: string;
  maxMessagesPerPrompt?: number;
  model?: string;
  runtimeRoutes?: RuntimeRoutesConfig;
  codexServiceTier?: 'default' | 'fast';
  effort?: string;
  urlPrefetch?: boolean;
  harnessPolicy?: HarnessPolicy;
  agentlyMailEnabled?: boolean;
  codexReasoningEffort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  turnInactivityTimeoutMs?: number;
  codexTurnTimeoutMs?: number;
  mcpServerToolAllow?: Record<string, string[]>;
  toolAccess?: 'none' | 'mcp-only';
  destinationScope?: DestinationScope;
}
export function parseContainerConfig(raw: Partial<ContainerConfig>): ContainerConfig {
  return {
    mcpServers: raw.mcpServers ?? {},
    packages: {
      apt: raw.packages?.apt ?? [],
      npm: raw.packages?.npm ?? [],
    },
    imageTag: raw.imageTag,
    additionalMounts: raw.additionalMounts ?? [],
    skills: raw.skills ?? 'all',
    mcpTools: raw.mcpTools,
    provider: raw.provider,
    groupName: raw.groupName,
    assistantName: raw.assistantName,
    agentGroupId: raw.agentGroupId,
    maxMessagesPerPrompt: raw.maxMessagesPerPrompt,
    model: raw.model,
    runtimeRoutes: raw.runtimeRoutes,
    codexServiceTier: raw.codexServiceTier,
    effort: raw.effort,
    urlPrefetch: raw.urlPrefetch,
    harnessPolicy: raw.harnessPolicy,
    agentlyMailEnabled: raw.agentlyMailEnabled,
    codexReasoningEffort: raw.codexReasoningEffort,
    turnInactivityTimeoutMs: raw.turnInactivityTimeoutMs,
    codexTurnTimeoutMs: raw.codexTurnTimeoutMs,
    mcpServerToolAllow: raw.mcpServerToolAllow,
    toolAccess: raw.toolAccess,
    destinationScope: raw.destinationScope,
  };
}

const STORED_GROUP_CONFIG_KEYS = [
  'mcpServers',
  'nmemCapability',
  'packages',
  'additionalMounts',
  'skills',
  'mcpTools',
  'assistantName',
  'maxMessagesPerPrompt',
  'effort',
  'urlPrefetch',
  'harnessPolicy',
  'turnInactivityTimeoutMs',
  'codexTurnTimeoutMs',
  'mcpServerToolAllow',
  'codexReasoningEffort',
  'runtimeRoutes',
  'cliScope',
  'toolAccess',
  'destinationScope',
] as const satisfies readonly (keyof ContainerConfig)[];

export function normalizeStoredGroupConfig(raw: Partial<ContainerConfig>): ContainerConfig {
  const out: Record<string, unknown> = {};
  for (const key of STORED_GROUP_CONFIG_KEYS) if (raw[key] !== undefined) out[key] = raw[key];
  return {
    ...(out as Partial<ContainerConfig>),
    mcpServers: raw.mcpServers ?? {},
    packages: { apt: raw.packages?.apt ?? [], npm: raw.packages?.npm ?? [] },
    additionalMounts: raw.additionalMounts ?? [],
    skills: raw.skills ?? 'all',
    cliScope: raw.cliScope ?? 'group',
  };
}
