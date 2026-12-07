import { Server, type CallToolResult, type Tool } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { DISABLED_EXTENSIONS_ENV, ownerEnabled, parseDisabledExtensionsEnv } from '@shared/extension-features.js';
import { errToString, writeStructuredError } from '../../core/structured-events.js';
import { maybeSaveLargeToolOutput } from './large-output-store.js';
import { redactArgs } from './redact.js';
import type { McpToolDefinition, McpToolHandlerCtx } from './types.js';

function log(msg: string): void {
  console.error(`[mcp-tools] ${msg}`);
}

function extractErrorText(result: CallToolResult): string {
  for (const block of result.content) {
    if (block.type === 'text') return block.text.slice(0, 500);
  }
  return '';
}

function topOfStack(err: unknown): string {
  if (!(err instanceof Error) || !err.stack) return '';
  return err.stack.split('\n').slice(0, 3).join('\n');
}

async function currentTaskId(): Promise<string | null> {
  try {
    const { getCurrentTurn } = await import('../../core/db/current-turn.js');
    const turn = getCurrentTurn();
    return turn?.classification === 'task' ? (turn.taskId ?? null) : null;
  } catch {
    return null;
  }
}

function errorCode(message: string): string | undefined {
  return /\(([A-Z][A-Z0-9_]+)\)\s*$/.exec(message)?.[1];
}

function guardLargeTextContent(name: string, result: CallToolResult): CallToolResult {
  const content = result.content.map((block) =>
    block.type === 'text'
      ? { ...block, text: maybeSaveLargeToolOutput({ toolName: name, content: block.text }) }
      : block,
  );
  return { ...result, content };
}

const allTools: McpToolDefinition[] = [];
const toolMap = new Map<string, McpToolDefinition>();
const knownToolNames = new Set<string>();
const moduleToolNames = new Map<string, string[]>();

const MCP_TOOL_ALLOW_ENV = 'NANOCLAW_MCP_TOOL_ALLOW';

let cachedAllowRaw: string | undefined;
let cachedAllow: Set<string> | undefined;
function selectedToolNames(): Set<string> | undefined {
  const raw = process.env[MCP_TOOL_ALLOW_ENV];
  if (raw === cachedAllowRaw) return cachedAllow;
  if (raw === undefined) {
    cachedAllowRaw = raw;
    cachedAllow = undefined;
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${MCP_TOOL_ALLOW_ENV} must be JSON string[]`);
  }
  if (!Array.isArray(parsed) || parsed.some((tool) => typeof tool !== 'string' || tool.trim() === '')) {
    throw new Error(`${MCP_TOOL_ALLOW_ENV} must be JSON string[]`);
  }
  if (new Set(parsed).size !== parsed.length) throw new Error(`${MCP_TOOL_ALLOW_ENV} must not contain duplicate names`);
  const unknown = parsed.filter((tool) => !knownToolNames.has(tool));
  if (unknown.length > 0) throw new Error(`${MCP_TOOL_ALLOW_ENV} names are not registered: ${unknown.join(', ')}`);
  cachedAllowRaw = raw;
  cachedAllow = new Set(parsed);
  return cachedAllow;
}

function isSelectedTool(name: string): boolean {
  const selected = selectedToolNames();
  if (selected === undefined || selected.has(name)) return true;
  const followed = toolMap.get(name)?.follows;
  return followed !== undefined && selected.has(followed);
}

export function registerTools(
  tools: McpToolDefinition[],
  knownTools: readonly string[] = tools.map((tool) => tool.tool.name),
): void {
  for (const name of knownTools) knownToolNames.add(name);
  for (const t of tools) {
    if (t.follows === t.tool.name) throw new Error(`tool "${t.tool.name}" cannot follow itself`);
    if (toolMap.has(t.tool.name)) {
      log(`Warning: tool "${t.tool.name}" already registered, skipping duplicate`);
      continue;
    }
    allTools.push(t);
    toolMap.set(t.tool.name, t);
  }
}

export function registerModuleTools(
  module: string,
  owner: string | null,
  tools: McpToolDefinition[],
  knownTools: readonly string[] = tools.map((tool) => tool.tool.name),
): void {
  moduleToolNames.set(module, [...knownTools]);
  if (ownerEnabled(owner, parseDisabledExtensionsEnv(process.env[DISABLED_EXTENSIONS_ENV]))) {
    registerTools(tools, knownTools);
    return;
  }
  for (const name of knownTools) knownToolNames.add(name);
}

export async function dispatchToolCall(
  name: string,
  args: Record<string, unknown>,
  ctx: McpToolHandlerCtx = {},
): Promise<CallToolResult> {
  const notSelected = !isSelectedTool(name);
  if (notSelected && knownToolNames.has(name)) {
    writeStructuredError({
      severity: 'warn',
      summary: `调用了名单里没有的工具：${name}`,
      taskId: await currentTaskId(),
      detail: { kind: 'agent.mcp-tool-not-selected', tool: name },
    });
  }
  if (notSelected || (knownToolNames.has(name) && !toolMap.has(name))) {
    return { isError: true, content: [{ type: 'text', text: `Tool is not enabled for this agent: ${name}` }] };
  }
  const tool = toolMap.get(name);

  if (!tool) {
    writeStructuredError({
      severity: 'error',
      summary: `MCP tool not found: ${name}`,
      taskId: await currentTaskId(),
      detail: {
        kind: 'agent.mcp-tool-error',
        tool: name,
        argsRedacted: redactArgs(args),
        exceptionMessage: 'unknown tool',
        stackTop: '',
        durationMs: 0,
        failureMode: 'unknown-tool',
        errorCode: 'MCP_UNKNOWN_TOOL',
      },
    });
    return { content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
  }

  const startedAt = Date.now();
  try {
    const result = await tool.handler(args, ctx);
    if (result.isError) {
      const exceptionMessage = extractErrorText(result);
      writeStructuredError({
        severity: 'error',
        summary: `MCP tool returned isError: ${name}`,
        taskId: await currentTaskId(),
        detail: {
          kind: 'agent.mcp-tool-error',
          tool: name,
          argsRedacted: redactArgs(args),
          exceptionMessage,
          stackTop: '',
          durationMs: Date.now() - startedAt,
          failureMode: 'returned-error',
          ...(errorCode(exceptionMessage) ? { errorCode: errorCode(exceptionMessage) } : {}),
        },
      });
    }
    const guarded = guardLargeTextContent(name, result);
    if (!guarded.isError) {
      writeStructuredError({
        severity: 'info',
        summary: `Tool call succeeded: ${name}`,
        taskId: await currentTaskId(),
        detail: { kind: 'agent.mcp-tool-succeeded', tool: name, durationMs: Date.now() - startedAt },
      });
    }
    return guarded;
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const exceptionMessage = errToString(err);
    writeStructuredError({
      severity: 'error',
      summary: `MCP tool threw: ${name}`,
      taskId: await currentTaskId(),
      detail: {
        kind: 'agent.mcp-tool-error',
        tool: name,
        argsRedacted: redactArgs(args),
        exceptionMessage,
        stackTop: topOfStack(err),
        durationMs,
        failureMode: 'threw',
        ...(errorCode(exceptionMessage) ? { errorCode: errorCode(exceptionMessage) } : {}),
      },
    });
    return {
      isError: true,
      content: [{ type: 'text', text: `Tool ${name} failed: ${exceptionMessage}` }],
    };
  }
}

export function _clearToolRegistryForTests(): void {
  allTools.length = 0;
  toolMap.clear();
  knownToolNames.clear();
  moduleToolNames.clear();
  cachedAllowRaw = undefined;
  cachedAllow = undefined;
}

export function registeredModuleTools(): Record<string, string[]> {
  return Object.fromEntries(moduleToolNames);
}

export function listSelectedTools(): Tool[] {
  return allTools.filter((entry) => isSelectedTool(entry.tool.name)).map((entry) => entry.tool);
}

export function buildMcpServer(): Server {
  const server = new Server({ name: 'nanoclaw', version: '2.0.0' }, { capabilities: { tools: {} } });

  server.setRequestHandler('tools/list', async () => ({
    tools: listSelectedTools(),
  }));

  server.setRequestHandler('tools/call', async (request, ctx) => {
    const { name, arguments: args, _meta } = request.params;
    const progressToken = _meta?.progressToken;
    const toolUseId =
      typeof progressToken === 'string' ? progressToken : progressToken != null ? String(progressToken) : undefined;
    return dispatchToolCall(name, args ?? {}, { toolUseId, signal: ctx.mcpReq.signal });
  });

  return server;
}

export async function startMcpServer(): Promise<void> {
  const advertised = listSelectedTools().map((t) => t.name);
  serveStdio(buildMcpServer, {
    onerror: (err) => log(`stdio transport error: ${err.message}`),
  });
  log(`MCP server started with ${advertised.length} tools: ${advertised.join(', ')}`);
}
