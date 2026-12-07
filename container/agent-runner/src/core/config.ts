import fs from 'fs';

import type { McpServerConfig } from '../shared/providers/types.js';

const SESSION_CONFIG_PATH = '/workspace/container.json';

export interface RunnerConfig {
  provider: string;
  assistantName: string;
  groupName: string;
  agentGroupId: string;
  maxMessagesPerPrompt: number;
  mcpServers: Record<string, McpServerConfig>;
  /** Undefined keeps the full built-in MCP catalog; [] deliberately keeps none. */
  mcpTools?: string[];
  /**
   * Per-group model override. Alias ("sonnet" | "opus" | "haiku") or full
   * model ID. Takes precedence over the host-wide ANTHROPIC_MODEL env var.
   * Undefined = use env var or SDK default.
   */
  model?: string;
  /**
   * Per-group reasoning effort. "low" | "medium" | "high" | "xhigh" | "max".
   * Undefined = SDK default.
   */
  effort?: string;
  harnessPolicy?: unknown;
  /** Optional provider turn inactivity budget in ms; provider clamps unsafe values. */
  turnInactivityTimeoutMs?: number;
  /** @deprecated Use turnInactivityTimeoutMs. Kept for existing Codex configs. */
  codexTurnTimeoutMs?: number;
  /** Listed servers expose only the named tools; an empty list exposes none. */
  mcpServerToolAllow?: Record<string, string[]>;
  /**
   * 'none' runs every turn with no built-in, web or MCP tool (the provider review profile).
   * 'mcp-only' keeps the MCP tools the group selects and drops every built-in, web and skill tool.
   */
  toolAccess?: 'none' | 'mcp-only';
}

const DEFAULT_MAX_MESSAGES = 10;

let _config: RunnerConfig | null = null;

function expandEnvTemplate(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (_match, key: string) => env[key] ?? '');
}

function expandMcpServerEnvTemplates(server: McpServerConfig): McpServerConfig {
  if ('url' in server) {
    const expanded = {
      ...server,
      url: expandEnvTemplate(server.url),
    };
    if (!server.headers) return expanded;
    return {
      ...expanded,
      headers: Object.fromEntries(
        Object.entries(server.headers).map(([key, value]) => [key, expandEnvTemplate(value)]),
      ),
    };
  }
  if (!server.env) return { ...server };
  return {
    ...server,
    env: Object.fromEntries(Object.entries(server.env).map(([key, value]) => [key, expandEnvTemplate(value)])),
  };
}

function expandMcpServersEnvTemplates(servers: Record<string, McpServerConfig>): Record<string, McpServerConfig> {
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => [name, expandMcpServerEnvTemplates(server)]),
  );
}

export function parseRunnerConfig(raw: Record<string, unknown>): RunnerConfig {
  const rawMcpServers = (raw.mcpServers as RunnerConfig['mcpServers']) || {};
  return {
    provider: typeof raw.provider === 'string' ? raw.provider.trim().toLowerCase() : '',
    assistantName: (raw.assistantName as string) || '',
    groupName: (raw.groupName as string) || '',
    agentGroupId: (raw.agentGroupId as string) || '',
    maxMessagesPerPrompt: (raw.maxMessagesPerPrompt as number) || DEFAULT_MAX_MESSAGES,
    mcpServers: expandMcpServersEnvTemplates(rawMcpServers),
    mcpTools: parseMcpTools(raw.mcpTools),
    model: (raw.model as string) || undefined,
    effort: (raw.effort as string) || undefined,
    harnessPolicy: raw.harnessPolicy,
    turnInactivityTimeoutMs:
      typeof raw.turnInactivityTimeoutMs === 'number'
        ? raw.turnInactivityTimeoutMs
        : typeof raw.codexTurnTimeoutMs === 'number'
          ? raw.codexTurnTimeoutMs
          : undefined,
    codexTurnTimeoutMs: typeof raw.codexTurnTimeoutMs === 'number' ? raw.codexTurnTimeoutMs : undefined,
    mcpServerToolAllow: parseMcpServerToolAllow(raw.mcpServerToolAllow),
    ...(raw.toolAccess === 'none' || raw.toolAccess === 'mcp-only' ? { toolAccess: raw.toolAccess } : {}),
  };
}

function parseMcpTools(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((tool) => typeof tool !== 'string' || tool.trim() === '')) {
    throw new Error('Runner configuration mcpTools must be an array of non-empty strings');
  }
  if (new Set(raw).size !== raw.length) throw new Error('Runner configuration mcpTools must not contain duplicates');
  return raw;
}

function parseMcpServerToolAllow(raw: unknown): Record<string, string[]> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string[]> = {};
  for (const [name, tools] of Object.entries(raw as Record<string, unknown>)) {
    if (Array.isArray(tools)) out[name] = tools.filter((t): t is string => typeof t === 'string');
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function readConfigFile(configPath: string): Record<string, unknown> {
  let text: string;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch {
    console.error(`[config] No config at ${configPath}`);
    return {};
  }
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    console.error(`[config] ${configPath} is not valid JSON`);
    return {};
  }
}

export function loadConfig(): RunnerConfig {
  if (_config) return _config;

  const raw = readConfigFile(SESSION_CONFIG_PATH);

  _config = parseRunnerConfig(raw);
  if (!_config.provider) {
    throw new Error('Runner configuration requires an explicit Runtime Route provider');
  }

  return _config;
}

export function getConfig(): RunnerConfig {
  if (!_config) throw new Error('Config not loaded — call loadConfig() first');
  return _config;
}
