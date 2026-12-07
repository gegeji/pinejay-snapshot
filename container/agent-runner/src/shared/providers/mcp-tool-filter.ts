import type { McpServerConfig as ClaudeSdkMcpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import {
  Client,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport,
  type Transport,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';

import { writeStructuredError } from '../../core/structured-events.js';
import type { McpServerConfig } from './types.js';

export const NMEM_MCP_SERVER_NAME = 'nowledge-mem';

const UPSTREAM_CALL_TIMEOUT_MS = 30 * 60_000;

const RECONNECT_WAIT_FIRST_MS = 1_000;
const RECONNECT_WAIT_MAX_MS = 60_000;

export function effectiveMcpServers<S>(
  mcpServers: Record<string, S>,
  mcpServerToolAllow: Record<string, string[]> | undefined,
): { mcpServers: Record<string, S>; mcpServerToolAllow: Record<string, string[]> | undefined } {
  const allow: Record<string, string[]> = { ...(mcpServerToolAllow ?? {}) };
  if (NMEM_MCP_SERVER_NAME in mcpServers && !(NMEM_MCP_SERVER_NAME in allow)) allow[NMEM_MCP_SERVER_NAME] = [];
  const servers: Record<string, S> = {};
  for (const [name, server] of Object.entries(mcpServers)) {
    if (allow[name]?.length === 0) continue;
    servers[name] = server;
  }
  for (const name of Object.keys(allow)) if (allow[name]!.length === 0) delete allow[name];
  return { mcpServers: servers, mcpServerToolAllow: Object.keys(allow).length > 0 ? allow : undefined };
}

export function unmountedMcpServers(
  mcpServers: Record<string, unknown>,
  mcpServerToolAllow: Record<string, string[]> | undefined,
): string[] {
  const kept = effectiveMcpServers(mcpServers, mcpServerToolAllow).mcpServers;
  return Object.keys(mcpServers).filter((name) => !(name in kept));
}

function upstreamTransport(server: McpServerConfig): Transport {
  if ('url' in server) {
    return new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: server.headers ? { headers: server.headers } : undefined,
    });
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  return new StdioClientTransport({
    command: server.command,
    args: server.args ?? [],
    env: { ...env, ...(server.env ?? {}) },
  });
}

function recordRefusal(serverName: string, tool: string, refusedBy: string): void {
  console.error(`[mcp-tool-filter] ${refusedBy} refused ${serverName}/${tool}: not in this group's tool list`);
  writeStructuredError({
    severity: 'warn',
    summary: `MCP tool outside the group's tool list refused: ${serverName}/${tool}`,
    detail: {
      kind: 'agent.mcp-tool-error',
      tool: `mcp__${serverName}__${tool}`,
      argsRedacted: {},
      exceptionMessage: 'tool is not in the tool list of this agent group',
      stackTop: '',
      durationMs: 0,
      failureMode: 'unknown-tool',
      errorCode: 'MCP_TOOL_NOT_ALLOWED',
    },
  });
}

function breaksConnection(err: unknown): boolean {
  return !ProtocolError.isInstance(err);
}

function toClaudeError(err: unknown): McpError | Error {
  if (ProtocolError.isInstance(err)) return new McpError(err.code, err.message, err.data);
  if (SdkError.isInstance(err)) {
    const code =
      err.code === SdkErrorCode.RequestTimeout
        ? ErrorCode.RequestTimeout
        : err.code === SdkErrorCode.ConnectionClosed
          ? ErrorCode.ConnectionClosed
          : ErrorCode.InternalError;
    return new McpError(code, err.message, err.data);
  }
  return err instanceof Error ? err : new Error('Internal error');
}

export function createToolFilterServer(
  serverName: string,
  upstream: McpServerConfig,
  allowed: readonly string[],
  connectUpstream: (server: McpServerConfig) => Transport = upstreamTransport,
  options: { now?: () => number } = {},
): McpServer {
  const now = options.now ?? Date.now;
  const allowedNames = new Set(allowed);
  const filter = new McpServer({ name: `${serverName}-filtered`, version: '1.0.0' }, { capabilities: { tools: {} } });
  let client: Promise<Client> | null = null;
  let failedConnects = 0;
  let nextConnectAt = 0;

  const drop = (stale: Promise<Client>, reason: string): void => {
    if (client !== stale) return;
    client = null;
    console.error(
      `[mcp-tool-filter] ${serverName}: dropped the upstream connection (${reason}); the next call reconnects`,
    );
    void stale.then((c) => c.close()).catch(() => {});
  };

  const upstreamClient = (): Promise<Client> => {
    if (client) return client;
    const wait = nextConnectAt - now();
    if (wait > 0) {
      return Promise.reject(
        new Error(`${serverName} could not be reached; the next connection attempt is in ${Math.ceil(wait / 1000)} s`),
      );
    }
    const attempt = (async () => {
      const next = new Client({ name: 'nanoclaw-tool-filter', version: '1.0.0' });
      await next.connect(connectUpstream(upstream));
      return next;
    })();
    client = attempt;
    attempt.then(
      (connected) => {
        failedConnects = 0;
        nextConnectAt = 0;
        connected.onclose = () => drop(attempt, 'connection closed');
      },
      (err) => {
        if (client === attempt) client = null;
        failedConnects += 1;
        const waitMs = Math.min(RECONNECT_WAIT_FIRST_MS * 2 ** (failedConnects - 1), RECONNECT_WAIT_MAX_MS);
        nextConnectAt = now() + waitMs;
        console.error(
          `[mcp-tool-filter] ${serverName}: connect failed (${err instanceof Error ? err.message : String(err)}); next attempt in ${waitMs / 1000} s`,
        );
      },
    );
    return attempt;
  };

  const withUpstream = async <T>(use: (c: Client) => Promise<T>): Promise<T> => {
    const current = upstreamClient();
    const connected = await current;
    try {
      return await use(connected);
    } catch (err) {
      if (breaksConnection(err)) drop(current, err instanceof Error ? err.message : String(err));
      throw toClaudeError(err);
    }
  };

  filter.server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    const result = await withUpstream((c) => c.listTools(request.params));
    return { ...result, tools: result.tools.filter((tool) => allowedNames.has(tool.name)) };
  });
  filter.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    if (!allowedNames.has(name)) {
      recordRefusal(serverName, name, 'the tool filter');
      return { isError: true, content: [{ type: 'text', text: `Tool ${name} is not available to this agent.` }] };
    }
    return withUpstream((c) =>
      c.callTool(request.params, { timeout: UPSTREAM_CALL_TIMEOUT_MS, resetTimeoutOnProgress: true }),
    );
  });
  filter.server.onclose = () => {
    const open = client;
    client = null;
    void open?.then((c) => c.close()).catch(() => {});
  };
  return filter;
}

function listedServerTool(
  qualified: string,
  toolAllow: Record<string, string[]>,
  safeName: (server: string) => string,
  separator: string,
): { server: string; tool: string } | null {
  let match: { server: string; tool: string } | null = null;
  let matchedPrefix = 0;
  for (const server of Object.keys(toolAllow)) {
    const prefix = `mcp__${safeName(server)}${separator}`;
    if (qualified.startsWith(prefix) && qualified.length > prefix.length && prefix.length > matchedPrefix) {
      match = { server, tool: qualified.slice(prefix.length) };
      matchedPrefix = prefix.length;
    }
  }
  return match;
}

const CLAUDE_UNKNOWN_TOOL = /^<tool_use_error>Error: No such tool available: (\S+?)[.\s<]/;

/**
 * Records the calls Claude Code refused because the tool is not in its list.
 * Claude Code answers them before any hook runs, with a tool result that names
 * the tool, so the result is the only trace.
 */
export function recordRuntimeRefusalsFromClaudeMessage(message: unknown, toolAllow: Record<string, string[]>): void {
  const m = message as { type?: string; message?: { content?: unknown } };
  if (m.type !== 'user' || !Array.isArray(m.message?.content)) return;
  for (const block of m.message.content as Array<{ type?: string; is_error?: boolean; content?: unknown }>) {
    if (block.type !== 'tool_result' || block.is_error !== true) continue;
    const text =
      typeof block.content === 'string'
        ? block.content
        : Array.isArray(block.content)
          ? (block.content as Array<{ text?: unknown }>)
              .map((part) => (typeof part.text === 'string' ? part.text : ''))
              .join('')
          : '';
    const name = CLAUDE_UNKNOWN_TOOL.exec(text)?.[1];
    if (!name) continue;
    // Claude Code keeps letters, digits, `_` and `-` of a server name.
    const listed = listedServerTool(name, toolAllow, (server) => server.replace(/[^A-Za-z0-9_-]/g, '_'), '__');
    if (listed) recordRefusal(listed.server, listed.tool, 'Claude Code');
  }
}

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g;
const CODEX_UNSUPPORTED_CALL = /\berror=unsupported call: (mcp__\S+)/;

/**
 * Records the calls Codex refused because the tool is not in its list. The
 * app-server sends no notification for them; its tool router logs each one as
 * an error line naming the tool's namespace (`mcp__` and the server) directly
 * followed by the tool.
 */
export function recordRuntimeRefusalFromCodexStderr(line: string, toolAllow: Record<string, string[]>): void {
  const name = CODEX_UNSUPPORTED_CALL.exec(line.replace(ANSI_ESCAPE, ''))?.[1];
  if (!name) return;
  // Codex keeps letters, digits and `_` of a server name.
  const listed = listedServerTool(name, toolAllow, (server) => server.replace(/[^A-Za-z0-9_]/g, '_'), '');
  if (listed) recordRefusal(listed.server, listed.tool, 'Codex');
}

export function filteredClaudeMcpServer(
  serverName: string,
  upstream: McpServerConfig,
  allowed: readonly string[],
): ClaudeSdkMcpServerConfig {
  return {
    type: 'sdk',
    name: serverName,
    instance: createToolFilterServer(serverName, upstream, allowed),
  };
}
