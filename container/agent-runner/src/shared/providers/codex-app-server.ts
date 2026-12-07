import fs from 'fs';
import path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { StringDecoder } from 'string_decoder';
import type { Readable } from 'stream';

import { requireAgentContainer } from './agent-instructions.js';
import { codexHomeDir } from './codex.js';
import { CODEX_GUARDED_TOOLS, codexSensitiveExtras, selfTestCodexGuardHook } from './codex-guard-hook.js';
import { createProviderLogger } from './provider-log.js';
import { guardToolCall } from './tool-guards.js';

const log = createProviderLogger('codex-app-server');

const INIT_TIMEOUT_MS = 30_000;

export const STALE_THREAD_RE = /thread\s+not\s+found|unknown\s+thread|thread[_\s]id|no such thread/i;

export function isCodexConnectFatalLine(line: string): boolean {
  const l = line.toLowerCase();
  if (l.includes('failed to refresh available models')) return false;
  if (l.includes('/mcp/') || l.includes('/wham/')) return false;
  if (l.includes('responses_websocket')) return true;
  return (
    l.includes('chatgpt.com') &&
    (l.includes('failed to connect to websocket') ||
      l.includes('failed to lookup address information') ||
      l.includes('eai_again'))
  );
}

export function tomlBasicString(value: string): string {
  if (value.includes('\n') || value.includes('\r')) {
    throw new Error(
      `MCP config value contains newline (not supported in config.toml): ${JSON.stringify(value.slice(0, 40))}${value.length > 40 ? '...' : ''}`,
    );
  }
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function tomlQuotedKey(value: string): string {
  return tomlBasicString(value);
}

let nextRequestId = 1;

interface JsonRpcRequest {
  id: number;
  method: string;
  params: Record<string, unknown>;
}

export interface JsonRpcResponse {
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface JsonRpcNotification {
  method: string;
  params: Record<string, unknown>;
}

export interface JsonRpcServerRequest {
  id: number;
  method: string;
  params: Record<string, unknown>;
}

type JsonRpcMessage = JsonRpcResponse | JsonRpcNotification | JsonRpcServerRequest;

function makeRequest(method: string, params: Record<string, unknown>): JsonRpcRequest {
  return { id: nextRequestId++, method, params };
}

function isResponse(msg: JsonRpcMessage): msg is JsonRpcResponse {
  return 'id' in msg && ('result' in msg || 'error' in msg) && !('method' in msg);
}

function isServerRequest(msg: JsonRpcMessage): msg is JsonRpcServerRequest {
  return 'id' in msg && 'method' in msg;
}

export interface AppServer {
  process: ChildProcess;
  stdoutLines: { close(): void };
  pending: Map<number, { resolve: (r: JsonRpcResponse) => void; reject: (e: Error) => void }>;
  notificationHandlers: ((n: JsonRpcNotification) => void)[];
  serverRequestHandlers: ((r: JsonRpcServerRequest) => void)[];
  stderrHandlers: ((line: string) => void)[];
  fatalError?: Error;
  fatalHandlers: ((err: Error) => void)[];
}

const pendingProxyLogins = new WeakMap<AppServer, string>();

/**
 * Split a JSON-lines stream on "\n" only.
 *
 * Node's readline also ends a line at U+2028 and U+2029, which JSON leaves
 * unescaped inside strings. Text carrying one of them (mail, web pages, tool
 * output) would cut a message in two, both halves would fail to parse, and the
 * request waiting for that message would time out. A thread whose history holds
 * such text would then fail on every resume.
 */
export function readJsonLines(input: Readable, onLine: (line: string) => void): { close(): void } {
  const decoder = new StringDecoder('utf8');
  let tail = '';
  let closed = false;
  const emit = (text: string): void => {
    const parts = (tail + text).split('\n');
    tail = parts.pop() ?? '';
    for (const part of parts) if (!closed) onLine(part.endsWith('\r') ? part.slice(0, -1) : part);
  };
  const onData = (chunk: Buffer | string): void => emit(typeof chunk === 'string' ? chunk : decoder.write(chunk));
  const onEnd = (): void => {
    emit(decoder.end());
    const last = tail;
    tail = '';
    if (last && !closed) onLine(last);
  };
  input.on('data', onData);
  input.on('end', onEnd);
  return {
    close: () => {
      closed = true;
      input.off('data', onData);
      input.off('end', onEnd);
    },
  };
}

export function spawnCodexAppServer(configOverrides: string[] = [], envOverride?: NodeJS.ProcessEnv): AppServer {
  const args = ['app-server', '--listen', 'stdio://'];
  for (const override of configOverrides) args.push('-c', override);

  const env = envOverride ?? process.env;
  const proxyUrl = env.OPENAI_BASE_URL;
  const proxyApiKey = env.OPENAI_API_KEY;
  if (proxyUrl && proxyApiKey) {
    args.push('-c', `openai_base_url=${tomlBasicString(proxyUrl)}`, '-c', 'cli_auth_credentials_store="ephemeral"');
  }
  log(`Spawning: codex ${args.join(' ')}`);
  const proc = spawn('codex', args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  });

  const server: AppServer = {
    process: proc,
    stdoutLines: { close: () => undefined },
    pending: new Map(),
    notificationHandlers: [],
    serverRequestHandlers: [],
    stderrHandlers: [],
    fatalHandlers: [],
  };

  if (proxyUrl && proxyApiKey) pendingProxyLogins.set(server, proxyApiKey);

  let stderrTail = '';
  const fanStderrLine = (line: string): void => {
    if (!line) return;
    log(`[stderr] ${line}`);
    for (const handler of [...server.stderrHandlers]) {
      try {
        handler(line);
      } catch {}
    }
  };
  proc.stderr?.on('data', (chunk: Buffer) => {
    const parts = (stderrTail + chunk.toString()).split('\n');
    stderrTail = parts.pop() ?? '';
    for (const raw of parts) fanStderrLine(raw.trim());
  });
  proc.stderr?.on('end', () => {
    const tail = stderrTail.trim();
    stderrTail = '';
    fanStderrLine(tail);
  });

  server.stdoutLines = readJsonLines(proc.stdout!, (line: string) => {
    if (!line.trim()) return;
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line);
    } catch {
      log(`[parse-error] ${line.slice(0, 200)}`);
      return;
    }

    if (isResponse(msg)) {
      const handler = server.pending.get(msg.id);
      if (handler) {
        server.pending.delete(msg.id);
        handler.resolve(msg);
      }
    } else if (isServerRequest(msg)) {
      for (const h of server.serverRequestHandlers) h(msg);
    } else if ('method' in msg) {
      for (const h of server.notificationHandlers) h(msg as JsonRpcNotification);
    }
  });

  proc.on('error', (err) => {
    log(`[process-error] ${err.message}`);
    markCodexAppServerFatal(server, err);
  });

  proc.on('exit', (code, signal) => {
    log(`[exit] code=${code} signal=${signal}`);
    const err = new Error(`Codex app-server exited: code=${code} signal=${signal}`);
    markCodexAppServerFatal(server, err);
  });

  return server;
}

export function markCodexAppServerFatal(server: AppServer, err: Error): void {
  if (!server.fatalError) server.fatalError = err;
  for (const [, handler] of server.pending) handler.reject(server.fatalError);
  server.pending.clear();
  for (const handler of [...server.fatalHandlers]) handler(server.fatalError);
}

export function sendCodexRequest(
  server: AppServer,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 60_000,
): Promise<JsonRpcResponse> {
  if (server.fatalError) return Promise.reject(server.fatalError);

  const req = makeRequest(method, params);
  const line = JSON.stringify(req) + '\n';

  return new Promise<JsonRpcResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      server.pending.delete(req.id);
      reject(new Error(`Timeout waiting for ${method} response (${timeoutMs}ms)`));
    }, timeoutMs);

    server.pending.set(req.id, {
      resolve: (r) => {
        clearTimeout(timer);
        resolve(r);
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    });

    try {
      server.process.stdin!.write(line);
    } catch (err) {
      clearTimeout(timer);
      server.pending.delete(req.id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export function sendCodexResponse(server: AppServer, id: number, result: unknown): void {
  const line = JSON.stringify({ id, result }) + '\n';
  try {
    server.process.stdin!.write(line);
  } catch (err) {
    log(`[send-error] Failed to send response for id=${id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function killCodexAppServer(server: AppServer): void {
  try {
    server.stdoutLines.close();
    server.process.kill('SIGTERM');
  } catch {}
}

export function guardApprovalRequest(method: string, params: Record<string, unknown>): string | null {
  const extras = codexSensitiveExtras();
  const cwd = typeof params.cwd === 'string' && params.cwd !== '' ? params.cwd : '/workspace/agent';
  if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
    const raw = params.command;
    const command = Array.isArray(raw) ? raw.join(' ') : typeof raw === 'string' ? raw : '';
    return guardToolCall('Bash', { command }, cwd, extras)?.stopReason ?? null;
  }
  if (method === 'applyPatchApproval') {
    const changes = params.fileChanges;
    if (typeof changes !== 'object' || changes === null) return null;
    const patch = Object.keys(changes)
      .map((file) => `*** Update File: ${file}`)
      .join('\n');
    return guardToolCall('apply_patch', { command: patch }, cwd, extras)?.stopReason ?? null;
  }
  return null;
}

export function attachCodexAutoApproval(server: AppServer, profile: 'normal' | 'review' = 'normal'): void {
  server.serverRequestHandlers.push((req) => {
    const method = req.method;
    log(`[approval] ${method}`);

    const refusal = profile === 'review' ? null : guardApprovalRequest(method, req.params);
    if (refusal) {
      log(`[approval] refused ${method}: ${refusal}`);
      sendCodexResponse(server, req.id, {
        decision: method === 'applyPatchApproval' || method === 'execCommandApproval' ? 'denied' : 'decline',
      });
      return;
    }

    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        sendCodexResponse(server, req.id, { decision: profile === 'review' ? 'decline' : 'accept' });
        break;
      case 'item/permissions/requestApproval':
        sendCodexResponse(
          server,
          req.id,
          profile === 'review'
            ? { permissions: { fileSystem: { read: [], write: [] }, network: { enabled: false } }, scope: 'session' }
            : {
                permissions: { fileSystem: { read: ['/'], write: ['/'] }, network: { enabled: true } },
                scope: 'session',
              },
        );
        break;
      case 'applyPatchApproval':
      case 'execCommandApproval':
        sendCodexResponse(server, req.id, { decision: profile === 'review' ? 'denied' : 'approved' });
        break;
      case 'item/tool/call': {
        const toolName = (req.params as { tool?: string }).tool || 'unknown';
        log(`[approval] Unexpected dynamic tool call: ${toolName}`);
        sendCodexResponse(server, req.id, {
          success: false,
          contentItems: [{ type: 'inputText', text: `Tool "${toolName}" is not available. Use MCP tools instead.` }],
        });
        break;
      }
      case 'item/tool/requestUserInput':
      case 'mcpServer/elicitation/request':
        sendCodexResponse(server, req.id, { input: null });
        break;
      default:
        log(`[approval] Unknown method ${method}, generic ${profile === 'review' ? 'deny' : 'accept'}`);
        sendCodexResponse(server, req.id, { decision: profile === 'review' ? 'decline' : 'accept' });
        break;
    }
  });
}

export async function initializeCodexAppServer(server: AppServer): Promise<void> {
  log('Sending initialize...');
  const resp = await sendCodexRequest(
    server,
    'initialize',
    {
      clientInfo: { name: 'nanoclaw', version: '1.0.0' },
      capabilities: { experimentalApi: false },
    },
    INIT_TIMEOUT_MS,
  );
  if (resp.error) throw new Error(`Initialize failed: ${resp.error.message}`);
  const proxyApiKey = pendingProxyLogins.get(server);
  if (proxyApiKey) {
    pendingProxyLogins.delete(server);
    const login = await sendCodexRequest(server, 'account/login/start', { type: 'apiKey', apiKey: proxyApiKey });
    if (login.error) throw new Error('Codex credential proxy login failed');
  }
  log('Initialize successful');
}

export interface ThreadParams {
  model: string;
  cwd: string;
  sandbox?: string;
  approvalPolicy?: string;
  personality?: string;
  baseInstructions?: string;
  developerInstructions?: string;
}

export async function startOrResumeCodexThread(
  server: AppServer,
  threadId: string | undefined,
  params: ThreadParams,
): Promise<string> {
  if (threadId) {
    log(`Resuming thread: ${threadId}`);
    const resp = await sendCodexRequest(server, 'thread/resume', {
      threadId,
      ...(params as unknown as Record<string, unknown>),
      ...serviceTierParams(),
    });
    if (!resp.error) {
      log(`Thread resumed: ${threadId}`);
      return threadId;
    }
    if (!STALE_THREAD_RE.test(resp.error.message)) {
      throw new Error(`thread/resume failed: ${resp.error.message}`);
    }
    log(`Stale thread ${threadId}; starting fresh thread.`);
  }

  log('Starting new thread...');
  const resp = await sendCodexRequest(server, 'thread/start', {
    ...(params as unknown as Record<string, unknown>),
    ...serviceTierParams(),
  });
  if (resp.error) throw new Error(`thread/start failed: ${resp.error.message}`);

  const result = resp.result as { thread?: { id?: string } } | undefined;
  const newThreadId = result?.thread?.id;
  if (!newThreadId) throw new Error('thread/start response missing thread ID');
  log(`New thread: ${newThreadId}`);
  return newThreadId;
}

export interface TurnParams {
  threadId: string;
  inputText: string;
  model?: string;
  cwd?: string;
  outputSchema?: Record<string, unknown>;
}

export async function startCodexTurn(server: AppServer, params: TurnParams): Promise<void> {
  const resp = await sendCodexRequest(server, 'turn/start', {
    threadId: params.threadId,
    input: [{ type: 'text', text: params.inputText }],
    model: params.model,
    cwd: params.cwd,
    ...serviceTierParams(),
    ...(params.outputSchema ? { outputSchema: params.outputSchema } : {}),
  });
  if (resp.error) throw new Error(`turn/start failed: ${resp.error.message}`);
}

export interface CodexStdioMcpServer {
  type?: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface CodexHttpMcpServer {
  type: 'http' | 'streamableHttp';
  url: string;
  headers?: Record<string, string>;
}

export type CodexMcpServer = CodexStdioMcpServer | CodexHttpMcpServer;

function renderMcpConfigToml(
  servers: Record<string, CodexMcpServer>,
  toolAllow: Readonly<Record<string, string[]>> = {},
): string {
  const lines: string[] = [];
  for (const [name, config] of Object.entries(servers)) {
    const serverKey = tomlQuotedKey(name);
    lines.push(`[mcp_servers.${serverKey}]`);
    const allowed = toolAllow[name];
    const enabledTools = allowed ? `enabled_tools = [${allowed.map(tomlBasicString).join(', ')}]` : null;
    if (isHttpMcpServer(config)) {
      lines.push(`url = ${tomlBasicString(config.url)}`);
      if (enabledTools) lines.push(enabledTools);
      if (config.headers && Object.keys(config.headers).length > 0) {
        lines.push(`[mcp_servers.${serverKey}.http_headers]`);
        for (const [key, value] of Object.entries(config.headers)) {
          lines.push(`${tomlQuotedKey(key)} = ${tomlBasicString(value)}`);
        }
      }
      lines.push('');
      continue;
    }

    lines.push('type = "stdio"');
    lines.push(`command = ${tomlBasicString(config.command)}`);
    if (config.args && config.args.length > 0) {
      const argsStr = config.args.map(tomlBasicString).join(', ');
      lines.push(`args = [${argsStr}]`);
    }
    if (enabledTools) lines.push(enabledTools);
    if (config.env && Object.keys(config.env).length > 0) {
      lines.push(`[mcp_servers.${serverKey}.env]`);
      for (const [key, value] of Object.entries(config.env)) {
        lines.push(`${tomlQuotedKey(key)} = ${tomlBasicString(value)}`);
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

function isHttpMcpServer(config: CodexMcpServer): config is CodexHttpMcpServer {
  return 'url' in config;
}

const CODEX_CARRIED_KEYS = ['model', 'model_reasoning_effort'] as const;

const CODEX_PINNED_FEATURE_LINES = ['[features]', 'plugins = false', 'remote_plugin = false'] as const;

const CODEX_HOST_RENDERED_KEYS = new Set(['hooks', 'mcp_servers', 'service_tier', 'features']);

function droppedConfigPaths(parsed: Record<string, unknown>, guardHooks: unknown): string[] {
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if ((CODEX_CARRIED_KEYS as readonly string[]).includes(key)) continue;
    if (key === 'hooks') {
      // Codex's own trust records live under hooks.state; only other differences are news.
      const { state: _state, ...rest } = (value ?? {}) as Record<string, unknown>;
      if (JSON.stringify(rest) !== JSON.stringify(guardHooks ?? {})) dropped.push(key);
      continue;
    }
    if (CODEX_HOST_RENDERED_KEYS.has(key)) continue;
    dropped.push(key);
  }
  return dropped;
}

export function carryCodexBaseConfig(
  config: string,
  guardHookCommand?: string,
): { carried: string; dropped: string[]; unparseable: string | null } {
  let parsed: Record<string, unknown>;
  try {
    parsed = Bun.TOML.parse(config) as Record<string, unknown>;
  } catch (err) {
    return { carried: '', dropped: [], unparseable: err instanceof Error ? err.message : String(err) };
  }
  const guardHooks = guardHookCommand
    ? (Bun.TOML.parse(renderGuardHookToml(guardHookCommand)) as { hooks?: unknown }).hooks
    : undefined;
  const lines: string[] = [];
  for (const key of CODEX_CARRIED_KEYS) {
    const value = parsed[key];
    if (typeof value === 'string' && value.trim() !== '') lines.push(`${key} = ${tomlBasicString(value)}`);
  }
  return { carried: lines.join('\n'), dropped: droppedConfigPaths(parsed, guardHooks), unparseable: null };
}

function renderGuardHookToml(command: string): string {
  return [
    '[[hooks.PreToolUse]]',
    `matcher = ${tomlBasicString(`^(${CODEX_GUARDED_TOOLS.join('|')})$`)}`,
    '[[hooks.PreToolUse.hooks]]',
    'type = "command"',
    `command = ${tomlBasicString(command)}`,
    'timeout = 15',
  ].join('\n');
}

function parseTomlSectionPath(line: string): string | null {
  const trimmedStart = line.trimStart();
  if (!trimmedStart.startsWith('[')) return null;

  let inString = false;
  let escaped = false;
  for (let i = 1; i < trimmedStart.length; i += 1) {
    const ch = trimmedStart[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === ']') {
      if (trimmedStart.slice(i + 1).trim() !== '') return null;
      return trimmedStart.slice(1, i).trim();
    }
  }

  return null;
}

export interface CodexConfigWriteOptions {
  toolAllow?: Readonly<Record<string, string[]>>;
  guardHookCommand?: string;
  projectDir?: string;
}

function removeCodexHookFiles(codexConfigDir: string, projectDir: string): void {
  for (const file of [
    path.join(codexConfigDir, 'hooks.json'),
    path.join(projectDir, '.codex', 'hooks.json'),
    path.join(projectDir, '.codex', 'config.toml'),
  ]) {
    try {
      fs.lstatSync(file);
    } catch {
      continue;
    }
    fs.rmSync(file, { recursive: true, force: true });
    log(`Removed ${file}`);
  }
}

export function writeCodexMcpConfigToml(
  servers: Record<string, CodexMcpServer>,
  options: CodexConfigWriteOptions = {},
): void {
  requireAgentContainer();
  const codexConfigDir = codexHomeDir();
  fs.mkdirSync(codexConfigDir, { recursive: true });
  const configTomlPath = path.join(codexConfigDir, 'config.toml');

  const baseConfig = fs.existsSync(configTomlPath) ? fs.readFileSync(configTomlPath, 'utf-8') : '';
  const carry = carryCodexBaseConfig(baseConfig, options.guardHookCommand);
  if (carry.unparseable !== null) {
    log(
      `WARNING: discarded the agent-writable Codex config.toml (not valid TOML: ${carry.unparseable}); using the Host baseline`,
    );
  } else if (carry.dropped.length > 0) {
    log(`WARNING: dropped settings from the agent-writable Codex config.toml: ${carry.dropped.join(', ')}`);
  }
  const sandbox = process.env.PINEJAY_TEST_STORAGE_SANDBOX;
  removeCodexHookFiles(
    codexConfigDir,
    options.projectDir ?? (sandbox ? path.join(sandbox, 'agent') : '/workspace/agent'),
  );
  const carriedBase = carry.carried;
  const baseWithReasoning = applyReasoningEffortToConfig(
    [carriedBase, CODEX_PINNED_FEATURE_LINES.join('\n')].filter(Boolean).join('\n'),
  );
  const mcpConfig = renderMcpConfigToml(servers, options.toolAllow);
  const hookConfig = options.guardHookCommand ? renderGuardHookToml(options.guardHookCommand) : '';
  const nextConfig = [applyServiceTierToConfig(baseWithReasoning), mcpConfig, hookConfig].filter(Boolean).join('\n\n');

  fs.writeFileSync(configTomlPath, nextConfig);
  log(`Wrote MCP config.toml (${Object.keys(servers).length} server(s))`);
}

function applyReasoningEffortToConfig(config: string): string {
  const reasoning = resolveReasoningEffort();
  if (!reasoning) return config;

  const newLine = `model_reasoning_effort = ${tomlBasicString(reasoning)}`;
  const lines = config.split(/\r?\n/);
  const out: string[] = [];
  let replaced = false;
  let inserted = false;

  for (const line of lines) {
    if (!inserted && !replaced && parseTomlSectionPath(line) !== null) {
      out.push(newLine);
      inserted = true;
      out.push(line);
      continue;
    }
    if (!replaced && /^\s*model_reasoning_effort\s*=/.test(line) && !inserted) {
      out.push(newLine);
      replaced = true;
      continue;
    }
    out.push(line);
  }

  if (!replaced && !inserted) out.push(newLine);

  return out.join('\n').replace(/\n+$/, '');
}

const VALID_REASONING_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export function resolveReasoningEffort(): string | null {
  const reasoning = process.env.NANOCLAW_CODEX_REASONING_EFFORT;
  if (!reasoning) return null;
  if (!VALID_REASONING_EFFORTS.has(reasoning)) {
    throw new Error(
      `NANOCLAW_CODEX_REASONING_EFFORT=${reasoning} is not a valid reasoning effort (expected one of: ${[...VALID_REASONING_EFFORTS].join(', ')})`,
    );
  }
  return reasoning;
}

interface ListedHook {
  key: string;
  command?: string;
  eventName: string;
  enabled: boolean;
  trustStatus: string;
  currentHash: string;
}

async function listGuardHooks(server: AppServer, command: string, cwd: string): Promise<ListedHook[]> {
  const resp = await sendCodexRequest(server, 'hooks/list', { cwds: [cwd] }, INIT_TIMEOUT_MS);
  if (resp.error) throw new Error(`hooks/list failed: ${resp.error.message}`);
  const data =
    (resp.result as { data?: { hooks?: ListedHook[]; errors?: { message: string }[] }[] } | undefined)?.data ?? [];
  const errors = data.flatMap((entry) => entry.errors ?? []);
  if (errors.length > 0) throw new Error(`Codex rejected the hook configuration: ${errors[0]?.message}`);
  return data
    .flatMap((entry) => entry.hooks ?? [])
    .filter((h) => h.eventName === 'preToolUse' && h.command === command);
}

const PROBE_STDERR_LINES = 10;

/** The exit event can arrive before the last stderr chunk, which often names the cause. */
async function stderrDrained(server: AppServer, waitMs = 500): Promise<void> {
  const stream = server.process.stderr;
  if (!stream || stream.readableEnded) return;
  await Promise.race([
    new Promise((resolve) => stream.once('end', resolve)),
    new Promise((resolve) => setTimeout(resolve, waitMs)),
  ]);
}

/**
 * Codex runs a hook only after its content hash is recorded under
 * `hooks.state` in config.toml, and app-server has no flag to skip that. The
 * generated hook is ours and unattended, so a short-lived app-server reads the
 * hash Codex computed and it is written back before the real one starts.
 * Throws instead of continuing unguarded.
 */
export async function trustCodexGuardHook(
  command: string,
  options: { cwd: string; configOverrides: string[]; env?: NodeJS.ProcessEnv },
): Promise<void> {
  requireAgentContainer();
  selfTestCodexGuardHook(command, options.env);
  const probe = spawnCodexAppServer(options.configOverrides, options.env);
  const stderr: string[] = [];
  probe.stderrHandlers.push((line) => {
    stderr.push(line);
    if (stderr.length > PROBE_STDERR_LINES) stderr.shift();
  });
  let hooks: ListedHook[];
  try {
    await initializeCodexAppServer(probe);
    hooks = await listGuardHooks(probe, command, options.cwd);
    if (hooks.length === 0) throw new Error('Codex did not load the tool-call guard hook; refusing to run unguarded');
  } catch (err) {
    if (probe.fatalError) await stderrDrained(probe);
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(stderr.length > 0 ? `${reason}; stderr: ${stderr.join(' / ')}` : reason);
  } finally {
    killCodexAppServer(probe);
  }
  const configTomlPath = path.join(codexHomeDir(), 'config.toml');
  const state = hooks
    .filter((h) => h.trustStatus !== 'trusted' && h.trustStatus !== 'managed')
    .map((h) => `[hooks.state.${tomlQuotedKey(h.key)}]\ntrusted_hash = ${tomlBasicString(h.currentHash)}`);
  if (state.length > 0) {
    fs.appendFileSync(configTomlPath, `\n\n${state.join('\n\n')}\n`);
  }
}

export async function verifyCodexGuardHook(server: AppServer, command: string, cwd: string): Promise<void> {
  const hooks = await listGuardHooks(server, command, cwd);
  const active = hooks.some((h) => h.enabled && (h.trustStatus === 'trusted' || h.trustStatus === 'managed'));
  if (!active) throw new Error('Codex is not running the tool-call guard hook; refusing to run unguarded');
}

const MCP_INVENTORY_TIMEOUT_MS = 60_000;
const MCP_INVENTORY_MAX_PAGES = 20;

export async function verifyCodexMcpInventory(
  server: AppServer,
  threadId: string,
  configuredServers: readonly string[],
): Promise<void> {
  const configured = new Set(configuredServers);
  const mounted: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; ; page += 1) {
    if (page === MCP_INVENTORY_MAX_PAGES) throw new Error('mcpServerStatus/list did not finish paging');
    const resp = await sendCodexRequest(
      server,
      'mcpServerStatus/list',
      { threadId, detail: 'toolsAndAuthOnly', ...(cursor ? { cursor } : {}) },
      MCP_INVENTORY_TIMEOUT_MS,
    );
    if (resp.error) throw new Error(`mcpServerStatus/list failed: ${resp.error.message}`);
    const result = resp.result as { data?: unknown; nextCursor?: unknown } | undefined;
    if (!Array.isArray(result?.data)) throw new Error('mcpServerStatus/list returned no server list');
    for (const entry of result.data) {
      const name = (entry as { name?: unknown } | null)?.name;
      if (typeof name !== 'string') throw new Error('mcpServerStatus/list returned a server without a name');
      mounted.push(name);
    }
    if (typeof result.nextCursor !== 'string' || result.nextCursor === '') break;
    cursor = result.nextCursor;
  }
  const extra = [...new Set(mounted.filter((name) => !configured.has(name)))].sort();
  if (extra.length > 0) {
    throw new Error(`Codex mounted MCP servers this launch did not configure: ${extra.join(', ')}`);
  }
}

export function createCodexConfigOverrides(): string[] {
  const overrides = [
    'features.use_linux_sandbox_bwrap=false',
    'tools.experimental_request_user_input={enabled=false}',
    // With a ChatGPT login Codex mounts every app connected to that account as
    // the `codex_apps` MCP server (mail, deploys, memory), outside the group's
    // tool list. Off for every container turn, so apps connected later stay out
    // too; the Host's structured turn disables the same feature.
    'features.apps=false',
  ];
  const tier = resolveServiceTier();
  if (tier) overrides.push(`service_tier=${tomlBasicString(tier)}`, 'features.fast_mode=true');

  const reasoning = resolveReasoningEffort();
  if (reasoning) {
    overrides.push(`model_reasoning_effort=${reasoning}`);
  }

  return overrides;
}

export function resolveServiceTier(): 'default' | 'fast' | null {
  const tier = process.env.NANOCLAW_CODEX_SERVICE_TIER;
  if (!tier) return null;
  if (tier !== 'default' && tier !== 'fast') throw new Error('NANOCLAW_CODEX_SERVICE_TIER must be default or fast');
  return tier;
}

function serviceTierParams(): { serviceTier?: string } {
  const tier = resolveServiceTier();
  return tier ? { serviceTier: tier } : {};
}

function applyServiceTierToConfig(config: string): string {
  const tier = resolveServiceTier();
  if (!tier) return config;
  const out = [`service_tier = ${tomlBasicString(tier)}`];
  let section: string | null = null;
  let hasFeatures = false;
  for (const line of config.split(/\r?\n/)) {
    const next = /^\s*\[\s*(?:features|"features"|'features')\s*\]\s*(?:#.*)?$/.test(line)
      ? 'features'
      : (parseTomlSectionPath(line) ?? (/^\s*\[.*\]\s*(?:#.*)?$/.test(line) ? 'other' : null));
    if (next !== null) {
      section = next;
      out.push(line);
      if (section === 'features') {
        hasFeatures = true;
        out.push('fast_mode = true');
      }
    } else if (section === null && /^\s*service_tier\s*=/.test(line)) {
      continue;
    } else if (section === 'features' && /^\s*fast_mode\s*=/.test(line)) {
      continue;
    } else {
      out.push(line);
    }
  }
  if (!hasFeatures) out.push('[features]', 'fast_mode = true');
  return out.join('\n');
}
