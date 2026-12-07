import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  query as sdkQuery,
  type HookCallback,
  type McpServerConfig as ClaudeSdkMcpServerConfig,
  type Options as ClaudeSdkOptions,
  type PreCompactHookInput,
} from '@anthropic-ai/claude-agent-sdk';

import { agentDefs } from '../agent-defs/index.js';
import { buildPostCompactReminder } from '../../core/compact-instructions.js';
import { getAllDestinations } from '../../core/destinations.js';
import { severityForSdkClassification, writeStructuredError } from '../../core/structured-events.js';
import { clearContainerToolInFlight, setContainerToolInFlight } from '../../core/db/connection.js';
import { getDiagnosticsManager } from '../lsp/manager.js';
import { HOST_PLUGIN_DIR, recordSkillUsage } from '../../core/skill-loader.js';
import { isSpawnPauseMarkerPresent, SPAWN_PAUSE_DENY_REASON } from '../../core/spawn-pause-reader.js';
import { ClaudeNeutralEventTranslator, sanitizeMcpServerName, type ClaudeNeutralRaw } from './neutral-events.js';
import { composeAgentInstructions } from './agent-instructions.js';
import { resolveClaudeCodeExecutable } from './claude-executable.js';
import { ClaudeUsageBaselineTracker, readCostStateBaseline } from './claude-usage-baseline.js';
import { filteredClaudeMcpServer, recordRuntimeRefusalsFromClaudeMessage } from './mcp-tool-filter.js';
import { createProviderLogger } from './provider-log.js';
import {
  classifyDestructiveBashCommand,
  containerSensitiveExtras,
  detectSensitiveFileAccess,
  guardToolCall,
  matchesSensitivePathPattern,
} from './tool-guards.js';
import { registerProvider } from './provider-registry.js';
import { resolveRotationReason } from './rotation.js';
import {
  TURN_INACTIVITY_TIMEOUT_MS,
  resolveTurnInactivityTimeoutMs,
  turnInactivityTimeoutError,
} from './turn-inactivity.js';
import type {
  AgentProvider,
  AgentQuery,
  McpServerConfig,
  ProviderErrorClassification,
  ProviderEvent,
  ProviderOptions,
  ProviderUsage,
  QueryInput,
} from './types.js';

/** Claude Code deletes session records older than this many days; the session page reads them. */
const TRANSCRIPT_RETENTION_DAYS = 36_500;

export const CLAUDE_HOST_ENV = {
  CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0',
} as const;

/**
 * Nothing the agent can write is a source of configuration.
 *
 * - `settingSources: []` reads no user, project or local settings, so
 *   `~/.claude/settings.json`, its `env`, `apiKeyHelper` and hooks, and
 *   workspace CLAUDE.md files and `.claude/` directories are ignored. The same
 *   switch drops `~/.claude/skills` and `~/.claude/agents`.
 * - `settings` is the flag tier the Host passes on the command line.
 * - `allowManagedHooksOnly` ignores every settings or frontmatter hook (those
 *   in skills, plugins and agents included) and keeps the hooks the Host gives
 *   the SDK as callbacks.
 * - `strictMcpConfig` leaves out `.mcp.json` and `~/.claude.json` servers.
 * - Skills come from a plugin the Host mounts read-only. `skipMcpDiscovery`
 *   keeps the plugin from declaring MCP servers.
 */
export function claudeHostLaunchOptions(
  reviewProfile: boolean,
  pluginDir: string | null,
): Pick<ClaudeSdkOptions, 'settingSources' | 'settings' | 'managedSettings' | 'strictMcpConfig' | 'plugins'> {
  return {
    settingSources: [],
    settings: { cleanupPeriodDays: TRANSCRIPT_RETENTION_DAYS },
    managedSettings: { allowManagedHooksOnly: true },
    strictMcpConfig: true,
    ...(!reviewProfile && pluginDir ? { plugins: [{ type: 'local', path: pluginDir, skipMcpDiscovery: true }] } : {}),
  };
}

const log = createProviderLogger('claude-provider');

export interface SdkRateLimitInfo {
  status?: string;
  resetsAt?: number;
  rateLimitType?: string;
  utilization?: number;
  errorCode?: string;
  overageDisabledReason?: string;
}

/**
 * Convert a rejected SDK rate-limit telemetry event into an actionable error.
 *
 * SDK 0.3.x emits `rate_limit_event` whenever subscription headroom changes,
 * so the usual `allowed` and `allowed_warning` states are telemetry rather
 * than failed turns. Only `rejected` is an error. The SDK's credit fields then
 * distinguish permanent quota exhaustion from a transient time window.
 */
export function classifyRateLimitEvent(
  info: SdkRateLimitInfo | undefined,
): { message: string; classification: 'rate-limit' | 'quota' } | null {
  if (info?.status !== 'rejected') return null;

  const outOfCredits = info.errorCode === 'credits_required' || info.overageDisabledReason === 'out_of_credits';
  const window = info.rateLimitType ? ` [${info.rateLimitType}]` : '';
  let reset = '';
  if (typeof info.resetsAt === 'number' && Number.isFinite(info.resetsAt)) {
    const resetMs = info.resetsAt < 1e12 ? info.resetsAt * 1000 : info.resetsAt;
    reset = ` (resets ${new Date(resetMs).toISOString()})`;
  }

  return {
    message: `${outOfCredits ? 'Out of credits' : 'Rate limit'}${window}${reset}`,
    classification: outOfCredits ? 'quota' : 'rate-limit',
  };
}

export const SDK_DISALLOWED_TOOLS = [
  'CronCreate',
  'CronDelete',
  'CronList',
  'ScheduleWakeup',
  'AskUserQuestion',
  'SendMessage',
  'EnterPlanMode',
  'ExitPlanMode',
  'EnterWorktree',
  'ExitWorktree',
];

export const TOOL_ALLOWLIST = [
  'Bash',
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'WebSearch',
  'WebFetch',
  'Task',
  'TaskOutput',
  'TaskStop',
  'TeamCreate',
  'TeamDelete',
  'TodoWrite',
  'ToolSearch',
  'Skill',
  'NotebookEdit',
];

/**
 * The SDK's `tools` option is the availability boundary: an empty array removes every built-in from the model
 * context, while `allowedTools: []` only means "auto-allow none".
 */
export function claudeToolOptions(
  profile: 'normal' | 'review' | 'mcp-only',
  mcpServers: Record<string, McpServerConfig>,
  mcpServerToolAllow: Record<string, string[]> | undefined,
): Pick<ClaudeSdkOptions, 'tools' | 'allowedTools' | 'disallowedTools' | 'mcpServers'> {
  if (profile === 'review')
    return {
      tools: [],
      allowedTools: [],
      disallowedTools: [...TOOL_ALLOWLIST, ...SDK_DISALLOWED_TOOLS],
      mcpServers: {},
    };
  const mcpAllowed = buildMcpAllowedTools(mcpServers, mcpServerToolAllow);
  const servers = claudeMcpServers(mcpServers, mcpServerToolAllow);
  if (profile === 'mcp-only')
    return {
      tools: [],
      allowedTools: mcpAllowed,
      disallowedTools: [...TOOL_ALLOWLIST, ...SDK_DISALLOWED_TOOLS],
      mcpServers: servers,
    };
  return {
    allowedTools: [...TOOL_ALLOWLIST, ...mcpAllowed],
    disallowedTools: SDK_DISALLOWED_TOOLS,
    mcpServers: servers,
  };
}

function toClaudeSdkMcpServers(servers: Record<string, McpServerConfig>): Record<string, ClaudeSdkMcpServerConfig> {
  const normalized: Record<string, ClaudeSdkMcpServerConfig> = {};
  for (const [name, server] of Object.entries(servers)) {
    if ('url' in server) {
      normalized[name] = {
        type: 'http',
        url: server.url,
        ...(server.headers ? { headers: server.headers } : {}),
      };
    } else {
      normalized[name] = server;
    }
  }
  return normalized;
}

function mcpAllowPattern(serverName: string): string {
  return `mcp__${sanitizeMcpServerName(serverName)}__*`;
}

/**
 * Allow patterns for one MCP server. Without a tool list: the whole-server
 * wildcard, so a server added via add_mcp_server / container.json is fully
 * reachable. With a list: exactly those tools, and none for an empty list.
 *
 * `allowedTools` only skips the permission prompt; under bypassPermissions it
 * does not limit what the model can see or call. The list is enforced by
 * `claudeMcpServers`, which mounts a listed server behind a filter.
 */
export function mcpAllowPatternsForServer(serverName: string, toolAllow?: string[]): string[] {
  if (toolAllow) {
    const sanitized = sanitizeMcpServerName(serverName);
    return toolAllow.map((tool) => `mcp__${sanitized}__${tool}`);
  }
  return [mcpAllowPattern(serverName)];
}

export function claudeMcpServers(
  servers: Record<string, McpServerConfig>,
  toolAllow: Record<string, string[]> = {},
): Record<string, ClaudeSdkMcpServerConfig> {
  const normalized = toClaudeSdkMcpServers(servers);
  const out: Record<string, ClaudeSdkMcpServerConfig> = {};
  for (const [name, server] of Object.entries(servers)) {
    const allowed = toolAllow[name];
    if (allowed === undefined) out[name] = normalized[name]!;
    else if (allowed.length > 0) out[name] = filteredClaudeMcpServer(name, server, allowed);
  }
  return out;
}

export function buildMcpAllowedTools(
  servers: Record<string, McpServerConfig>,
  mcpServerToolAllow: Record<string, string[]> = {},
): string[] {
  return Object.keys(servers).flatMap((name) => mcpAllowPatternsForServer(name, mcpServerToolAllow[name]));
}

interface SDKUserMessage {
  type: 'user';
  message: { role: 'user'; content: string };
  parent_tool_use_id: null;
  session_id: string;
}

class MessageStream {
  private queue: SDKUserMessage[] = [];
  private waiting: (() => void) | null = null;
  private done = false;

  push(text: string): void {
    this.queue.push({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      session_id: '',
    });
    this.waiting?.();
  }

  end(): void {
    this.done = true;
    this.waiting?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    while (true) {
      while (this.queue.length > 0) {
        yield this.queue.shift()!;
      }
      if (this.done) return;
      await new Promise<void>((r) => {
        this.waiting = r;
      });
      this.waiting = null;
    }
  }
}

interface ParsedMessage {
  role: 'user' | 'assistant';
  content: string;
}

function parseTranscript(content: string): ParsedMessage[] {
  const messages: ParsedMessage[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.type === 'user' && entry.message?.content) {
        const text =
          typeof entry.message.content === 'string'
            ? entry.message.content
            : entry.message.content.map((c: { text?: string }) => c.text || '').join('');
        if (text) messages.push({ role: 'user', content: text });
      } else if (entry.type === 'assistant' && entry.message?.content) {
        const textParts = entry.message.content
          .filter((c: { type: string }) => c.type === 'text')
          .map((c: { text: string }) => c.text);
        const text = textParts.join('');
        if (text) messages.push({ role: 'assistant', content: text });
      }
    } catch {}
  }
  return messages;
}

function formatTranscriptMarkdown(messages: ParsedMessage[], title?: string | null, assistantName?: string): string {
  const now = new Date();
  const dateStr = now.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
  const lines = [`# ${title || 'Conversation'}`, '', `Archived: ${dateStr}`, '', '---', ''];
  for (const msg of messages) {
    const sender = msg.role === 'user' ? 'User' : assistantName || 'Assistant';
    const content = msg.content.length > 2000 ? msg.content.slice(0, 2000) + '...' : msg.content;
    lines.push(`**${sender}**: ${content}`, '');
  }
  return lines.join('\n');
}

export { classifyDestructiveBashCommand, detectSensitiveFileAccess, matchesSensitivePathPattern };

export function claudeToolGuard(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  return guardToolCall(toolName, toolInput, cwd, containerSensitiveExtras(env));
}

const preToolUseHook: HookCallback = async (input) => {
  const i = input as {
    tool_name?: string;
    tool_input?: Record<string, unknown>;
    tool_use_id?: string;
    session_id?: string;
    cwd?: string;
  };
  const toolName = i.tool_name ?? '';
  const cwd = i.cwd ?? '/workspace/agent';

  if (SDK_DISALLOWED_TOOLS.includes(toolName)) {
    return {
      decision: 'block',
      stopReason: `Tool '${toolName}' is not available in this environment — use the nanoclaw equivalent.`,
    } as unknown as ReturnType<HookCallback>;
  }

  const verdict = claudeToolGuard(toolName, i.tool_input, cwd);
  if (verdict) {
    log(
      verdict.kind === 'destructive'
        ? `PreToolUse: hard-blocked destructive Bash command — ${verdict.reason}`
        : `PreToolUse: blocked sensitive-path access — ${verdict.reason}`,
    );
    return { decision: 'block', stopReason: verdict.stopReason } as unknown as ReturnType<HookCallback>;
  }

  if (toolName === 'Task' && isSpawnPauseMarkerPresent()) {
    log('PreToolUse: denied Task spawn — global spawn pause active');
    return {
      decision: 'block',
      stopReason: SPAWN_PAUSE_DENY_REASON,
    } as unknown as ReturnType<HookCallback>;
  }

  if (toolName === 'Skill') {
    const slugRaw = i.tool_input?.skill ?? i.tool_input?.name ?? i.tool_input?.command;
    const slug = typeof slugRaw === 'string' && slugRaw.length > 0 ? slugRaw.replace(/^\//, '') : 'unknown';
    const sessionId = i.session_id ?? 'unknown';
    const groupDir = i.cwd ?? '/workspace/agent';
    recordSkillUsage({ slug, sessionId, groupDir, now: () => new Date().toISOString() });
  }

  if ((toolName === 'Write' || toolName === 'Edit') && typeof i.tool_input?.file_path === 'string' && i.tool_use_id) {
    getDiagnosticsManager().notePreEdit(i.tool_use_id, i.tool_input.file_path, cwd);
  }

  const declaredTimeoutMs =
    toolName === 'Bash' && typeof i.tool_input?.timeout === 'number' ? (i.tool_input.timeout as number) : null;
  try {
    setContainerToolInFlight(toolName, declaredTimeoutMs);
  } catch (err) {
    log(`PreToolUse: failed to record container_state: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { continue: true };
};

const postToolUseHook: HookCallback = async (input) => {
  try {
    clearContainerToolInFlight();
  } catch (err) {
    log(`PostToolUse: failed to clear container_state: ${err instanceof Error ? err.message : String(err)}`);
  }

  const i = input as {
    hook_event_name?: string;
    tool_name?: string;
    tool_input?: Record<string, unknown>;
    tool_use_id?: string;
    cwd?: string;
  };
  if (
    i.hook_event_name === 'PostToolUse' &&
    (i.tool_name === 'Write' || i.tool_name === 'Edit') &&
    typeof i.tool_input?.file_path === 'string' &&
    i.tool_use_id
  ) {
    const cwd = i.cwd ?? '/workspace/agent';
    let additionalContext: string | null = null;
    try {
      additionalContext = await getDiagnosticsManager().reportAfterEdit(i.tool_use_id, i.tool_input.file_path, cwd);
    } catch (err) {
      log(`PostToolUse: LSP diagnostics failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (additionalContext) {
      return {
        continue: true,
        hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext },
      } as unknown as ReturnType<HookCallback>;
    }
  }

  return { continue: true };
};

function archiveTranscriptFile(
  transcriptPath: string | undefined,
  sessionId: string | undefined,
  assistantName?: string,
): boolean {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    log('No transcript found for archiving');
    return false;
  }

  try {
    const content = fs.readFileSync(transcriptPath, 'utf-8');
    const messages = parseTranscript(content);
    if (messages.length === 0) return false;

    let summary: string | undefined;
    const indexPath = path.join(path.dirname(transcriptPath), 'sessions-index.json');
    if (fs.existsSync(indexPath)) {
      try {
        const index = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
        summary = index.entries?.find(
          (e: { sessionId: string; summary?: string }) => e.sessionId === sessionId,
        )?.summary;
      } catch {}
    }

    const name = summary
      ? summary
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 50)
      : `conversation-${new Date().getHours().toString().padStart(2, '0')}${new Date().getMinutes().toString().padStart(2, '0')}`;

    const conversationsDir = process.env.NANOCLAW_CONVERSATIONS_DIR || '/workspace/agent/conversations';
    fs.mkdirSync(conversationsDir, { recursive: true });
    const filename = `${new Date().toISOString().split('T')[0]}-${name}.md`;
    fs.writeFileSync(path.join(conversationsDir, filename), formatTranscriptMarkdown(messages, summary, assistantName));
    log(`Archived conversation to ${filename}`);
    return true;
  } catch (err) {
    log(`Failed to archive transcript: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

function createPreCompactHook(assistantName?: string): HookCallback {
  return async (input) => {
    const preCompact = input as PreCompactHookInput;
    archiveTranscriptFile(preCompact.transcript_path, preCompact.session_id, assistantName);
    return {};
  };
}

export function hostPluginDirOrReport(pluginDir: string = HOST_PLUGIN_DIR): string | null {
  if (fs.existsSync(pluginDir)) return pluginDir;
  log(`ERROR: Host skill plugin ${pluginDir} is not mounted; this run has no skills`);
  writeStructuredError({
    severity: severityForSdkClassification('unknown'),
    summary: 'Agent SDK error: unknown',
    detail: {
      kind: 'agent.sdk-error',
      classification: 'unknown',
      rawMessage: `Host skill plugin ${pluginDir} is not mounted; the agent runs without skills`,
      provider: 'claude',
    },
  });
  return null;
}

export function createPostCompactHook(
  readDestinationNames: () => string[] = () => getAllDestinations().map((d) => d.name),
): HookCallback {
  return async () => {
    try {
      return {
        hookSpecificOutput: {
          hookEventName: 'SessionStart' as const,
          additionalContext: buildPostCompactReminder(readDestinationNames()),
        },
      };
    } catch (err) {
      log(`Post-compaction reminder skipped: ${err instanceof Error ? err.message : String(err)}`);
      return {};
    }
  };
}

function transcriptRotateBytes(): number {
  return Number(process.env.CLAUDE_TRANSCRIPT_ROTATE_BYTES) || 12 * 1024 * 1024;
}

function transcriptRotateAgeMs(): number {
  const raw = process.env.CLAUDE_TRANSCRIPT_ROTATE_AGE_DAYS;
  if (raw === undefined || raw.trim() === '') return 14 * 86_400_000;
  const days = Number(raw);
  if (!Number.isFinite(days)) return 14 * 86_400_000;
  return days > 0 ? days * 86_400_000 : Infinity;
}

function claudeProjectsDir(): string {
  const base = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME || os.homedir(), '.claude');
  return path.join(base, 'projects');
}

function findTranscriptPath(sessionId: string): string | null {
  const projects = claudeProjectsDir();
  let dirs: string[];
  try {
    dirs = fs.readdirSync(projects);
  } catch {
    return null;
  }
  for (const dir of dirs) {
    const candidate = path.join(projects, dir, `${sessionId}.jsonl`);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function transcriptStartMs(transcriptPath: string): number | null {
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const firstLine = buf.toString('utf-8', 0, n).split('\n', 1)[0];
      const ts = JSON.parse(firstLine)?.timestamp;
      const ms = ts ? Date.parse(ts) : NaN;
      return Number.isNaN(ms) ? null : ms;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

const CLAUDE_CODE_AUTO_COMPACT_WINDOW = process.env.NANOCLAW_AUTO_COMPACT_WINDOW ?? '900000';

const STALE_SESSION_RE = /no conversation found|ENOENT.*\.jsonl|session.*not found/i;

function formatCompactBoundaryMessage(message: { compact_metadata?: { pre_tokens?: number } }): string {
  const meta = message.compact_metadata;
  const detail = meta?.pre_tokens ? ` (${meta.pre_tokens.toLocaleString()} tokens compacted)` : '';
  return `Context compacted${detail}.`;
}

interface SdkErrorPayload {
  message?: string;
  status?: number;
  code?: string;
  request_id?: string;
}

export function classifySdkError(err: SdkErrorPayload | undefined): ProviderErrorClassification {
  if (!err) return 'unknown';
  const status = err.status;
  const code = err.code ?? '';
  const msg = (err.message ?? '').toLowerCase();

  if (status === 401 || status === 403) return 'auth';
  if (msg.includes('invalid api key') || msg.includes('authentication') || msg.includes('unauthorized')) {
    return 'auth';
  }

  if (status === 429) return 'rate-limit';

  if (status === 402) return 'quota';
  if (msg.includes('quota') || msg.includes('credit') || msg.includes('insufficient_quota')) return 'quota';

  if (msg.includes('context') && (msg.includes('window') || msg.includes('length') || msg.includes('exceed'))) {
    return 'context-overflow';
  }
  if (msg.includes('prompt is too long') || msg.includes('token limit')) return 'context-overflow';

  if (status === 529 || code === 'overloaded_error' || msg.includes('overloaded') || msg.includes('at capacity')) {
    return 'capacity';
  }

  if (
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'ENOTFOUND' ||
    code === 'ECONNREFUSED' ||
    code === 'EAI_AGAIN'
  ) {
    return 'network';
  }
  if (status !== undefined && status >= 500) return 'network';

  const isPolicyBlock =
    msg.includes('usage policies') ||
    msg.includes('safety system') ||
    msg.includes('content management policy') ||
    msg.includes('flagged for') ||
    code === 'content_policy_violation';
  const isThinkingBlock =
    msg.includes('cannot be modified') ||
    msg.includes('must remain as they were') ||
    (msg.includes('thinking') && msg.includes('signature'));
  const isBadParameter =
    msg.includes('unsupported parameter') ||
    msg.includes('unknown parameter') ||
    msg.includes('unexpected parameter') ||
    code === 'unsupported_parameter' ||
    code === 'unknown_parameter';
  if (isPolicyBlock || isThinkingBlock || isBadParameter) return 'client-error';

  return 'unknown';
}

interface ClaudeSdkUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

interface ClaudeSdkModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  costUSD?: number;
  costBasis?: 'list' | 'managed' | 'unknown';
}

function billedTokens(entry: ClaudeSdkModelUsage): number {
  return (
    (entry.inputTokens ?? 0) +
    (entry.cacheReadInputTokens ?? 0) +
    (entry.cacheCreationInputTokens ?? 0) +
    (entry.outputTokens ?? 0)
  );
}

function sumModelUsage(
  modelUsage: Record<string, ClaudeSdkModelUsage>,
): { input: number; cacheRead: number; cacheWrite: number; output: number } | null {
  const totals = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  let sawTokenField = false;
  for (const entry of Object.values(modelUsage)) {
    if (!entry) continue;
    for (const [key, bucket] of [
      ['inputTokens', 'input'],
      ['cacheReadInputTokens', 'cacheRead'],
      ['cacheCreationInputTokens', 'cacheWrite'],
      ['outputTokens', 'output'],
    ] as const) {
      const value = entry[key];
      if (typeof value !== 'number') continue;
      totals[bucket] += value;
      sawTokenField = true;
    }
  }
  return sawTokenField ? totals : null;
}

function dominantModelId(modelUsage: Record<string, ClaudeSdkModelUsage>): string | null {
  let best: { id: string; tokens: number } | null = null;
  for (const [id, entry] of Object.entries(modelUsage)) {
    const tokens = billedTokens(entry ?? {});
    if (!best || tokens > best.tokens || (tokens === best.tokens && id < best.id)) {
      best = { id, tokens };
    }
  }
  return best?.id ?? null;
}

/**
 * Build the normalized + native-breakdown usage from a Claude SDK result
 * message. Cost comes from the SDK (total_cost_usd), so costEstimated is false.
 * Returns undefined only when the SDK reported no usage at all, so the trace
 * row stays NULL rather than recording zeros.
 *
 * The result is a cumulative SNAPSHOT, not this turn's usage: `total_cost_usd`
 * and `modelUsage` are running totals for the whole query(), a resumed session
 * continues from the totals its transcript saved, and `/clear` resets them
 * (SDK 0.3.x `SDKResultSuccess` docs). The poll-loop resumes the same session
 * for every batch, so reading them as per-turn values added the running total
 * into the ledger once per turn. The snapshot is reported verbatim with
 * `cumulative: true` and the SDK session id; ClaudeProvider.query() attaches
 * the baseline it continues from (claude-usage-baseline.ts) and the host
 * ledger subtracts that baseline (src/shared/contracts/shared/usage-cumulative.ts).
 *
 * tokens_in counts ALL billed input (uncached + cache read + cache write) so it
 * is comparable to codex's input total; the split is preserved in `breakdown`.
 */
function buildClaudeUsage(
  usage: ClaudeSdkUsage | undefined,
  totalCostUsd: number | undefined,
  modelUsage: Record<string, ClaudeSdkModelUsage> | undefined,
  sessionId: string | undefined,
): ProviderUsage | undefined {
  if (!usage && totalCostUsd == null) return undefined;
  const totals = modelUsage ? sumModelUsage(modelUsage) : null;
  const input = totals?.input ?? usage?.input_tokens ?? 0;
  const cacheRead = totals?.cacheRead ?? usage?.cache_read_input_tokens ?? 0;
  const cacheWrite = totals?.cacheWrite ?? usage?.cache_creation_input_tokens ?? 0;
  const output = totals?.output ?? usage?.output_tokens ?? 0;
  return {
    provider: 'claude',
    tokensIn: input + cacheRead + cacheWrite,
    tokensOut: output,
    costUsd: totalCostUsd ?? null,
    costEstimated: false,
    breakdown: [
      { key: 'input_tokens', label: 'Input (uncached)', value: input },
      { key: 'cache_read_input_tokens', label: 'Cache read', value: cacheRead },
      { key: 'cache_creation_input_tokens', label: 'Cache write', value: cacheWrite },
      { key: 'output_tokens', label: 'Output', value: output },
    ],
    rawUsage: modelUsage ? { modelUsage } : undefined,
    modelId: modelUsage ? dominantModelId(modelUsage) : null,
    cumulative: true,
    providerSessionId: sessionId || null,
  };
}

export function claudePartialMessageOptions(textDeltas: boolean | undefined): { includePartialMessages?: true } {
  return textDeltas === true ? { includePartialMessages: true } : {};
}

export function translateClaudeSdkMessage(message: unknown): ProviderEvent[] {
  const events: ProviderEvent[] = [{ type: 'activity' }];
  const m = message as {
    type?: string;
    subtype?: string;
    event?: { type?: string; delta?: { type?: string; text?: string } };
    parent_tool_use_id?: string | null;
    session_id?: string;
    result?: string;
    summary?: string;
    compact_metadata?: { pre_tokens?: number };
    error?: SdkErrorPayload;
    model?: string;
    usage?: ClaudeSdkUsage;
    total_cost_usd?: number;
    modelUsage?: Record<string, ClaudeSdkModelUsage>;
    // `is_error`/`errors` only appear on the SDK's error-subtype result
    // (SDKResultError — error_during_execution, error_max_turns,
    // error_max_budget_usd, error_max_structured_output_retries), which carries
    // no `result` field at all.
    is_error?: boolean;
    errors?: string[];
    rate_limit_info?: SdkRateLimitInfo;
  };

  if (m.type === 'stream_event') {
    // A sub-agent's stream carries its own parent_tool_use_id; only the
    // top-level assistant's text can become the turn's reply.
    if (!m.parent_tool_use_id) {
      if (m.event?.type === 'message_start') {
        events.push({ type: 'text-delta', text: '', restart: true });
      } else if (
        m.event?.type === 'content_block_delta' &&
        m.event.delta?.type === 'text_delta' &&
        typeof m.event.delta.text === 'string' &&
        m.event.delta.text
      ) {
        events.push({ type: 'text-delta', text: m.event.delta.text });
      }
    }
  } else if (m.type === 'system' && m.subtype === 'init' && m.session_id) {
    events.push({ type: 'init', continuation: m.session_id });
  } else if (m.type === 'result') {
    const hasResultText = typeof m.result === 'string';
    const text = hasResultText ? (m.result as string) : m.errors?.length ? m.errors.join('\n') : null;
    events.push({
      type: 'result',
      text,
      usage: buildClaudeUsage(m.usage, m.total_cost_usd, m.modelUsage, m.session_id),
      isError: !hasResultText && m.is_error === true,
    });
  } else if (m.type === 'system' && m.subtype === 'api_retry') {
    events.push({
      type: 'error',
      message: m.error?.message ?? 'API retry',
      retryInFlight: true,
      classification: 'network',
      model: m.model,
      requestId: m.error?.request_id,
    });
  } else if (m.type === 'rate_limit_event') {
    const blocked = classifyRateLimitEvent(m.rate_limit_info);
    if (blocked) {
      events.push({ type: 'error', ...blocked, model: m.model });
    } else if (m.rate_limit_info?.status === 'allowed_warning') {
      const utilization = m.rate_limit_info.utilization;
      log(
        `Rate-limit warning: ${m.rate_limit_info.rateLimitType ?? 'window'} at ${
          utilization == null ? 'high' : `${Math.round(utilization * 100)}%`
        } utilization`,
      );
    }
  } else if (m.type === 'system' && m.subtype === 'compact_boundary') {
    events.push({ type: 'compacted', text: formatCompactBoundaryMessage(m) });
  } else if (m.type === 'system' && m.subtype === 'error') {
    events.push({
      type: 'error',
      message: m.error?.message ?? 'SDK error',
      classification: classifySdkError(m.error),
      model: m.model,
      requestId: m.error?.request_id,
    });
  }

  return events;
}

async function nextSdkMessageWithInactivityTimeout(
  iterator: AsyncIterator<unknown>,
  timeoutMs: number,
): Promise<IteratorResult<unknown>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      iterator.next(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(turnInactivityTimeoutError(timeoutMs)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function* translateClaudeSdkStreamWithInactivityTimeout(
  sdkResult: AsyncIterable<unknown>,
  options: { timeoutMs?: number; isAborted?: () => boolean; onSdkMessage?: (message: unknown) => void } = {},
): AsyncGenerator<ProviderEvent> {
  const timeoutMs = options.timeoutMs ?? TURN_INACTIVITY_TIMEOUT_MS;
  const iterator = sdkResult[Symbol.asyncIterator]();
  let messageCount = 0;
  let finished = false;
  try {
    while (true) {
      if (options.isAborted?.()) return;

      const next = await nextSdkMessageWithInactivityTimeout(iterator, timeoutMs);
      if (next.done) {
        finished = true;
        break;
      }
      if (options.isAborted?.()) return;

      messageCount++;
      options.onSdkMessage?.(next.value);
      for (const event of translateClaudeSdkMessage(next.value)) {
        yield event;
      }
    }
  } finally {
    if (!finished) {
      try {
        await iterator.return?.();
      } catch {}
    }
    log(`Query completed after ${messageCount} SDK messages`);
  }
}

export class ClaudeProvider implements AgentProvider {
  readonly supportsNativeSlashCommands = true;
  readonly archivesConversations = true;

  private assistantName?: string;
  private mcpServers: Record<string, McpServerConfig>;
  private mcpServerToolAllow: Record<string, string[]>;
  private env: Record<string, string | undefined>;
  private additionalDirectories?: string[];
  private model?: string;
  private effort?: string;
  private turnInactivityTimeoutMs: number;

  constructor(options: ProviderOptions = {}) {
    this.assistantName = options.assistantName;
    this.mcpServers = options.mcpServers ?? {};
    this.mcpServerToolAllow = options.mcpServerToolAllow ?? {};
    this.additionalDirectories = options.additionalDirectories;
    this.model = options.model;
    this.effort = options.effort;
    this.turnInactivityTimeoutMs = resolveTurnInactivityTimeoutMs(
      options.turnInactivityTimeoutMs ?? options.codexTurnTimeoutMs,
    );
    this.env = {
      ...(options.env ?? {}),
      ...CLAUDE_HOST_ENV,
      CLAUDE_CODE_AUTO_COMPACT_WINDOW,
    };
  }

  isSessionInvalid(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    return STALE_SESSION_RE.test(msg);
  }

  maybeRotateContinuation(continuation: string): string | null {
    const transcriptPath = findTranscriptPath(continuation);
    if (!transcriptPath) return null;

    const reason = resolveRotationReason({
      path: transcriptPath,
      startMs: transcriptStartMs(transcriptPath),
      maxBytes: transcriptRotateBytes(),
      maxAgeMs: transcriptRotateAgeMs(),
    });
    if (!reason) return null;

    archiveTranscriptFile(transcriptPath, continuation, this.assistantName);
    try {
      fs.renameSync(transcriptPath, `${transcriptPath}.rotated-${Date.now()}`);
    } catch (err) {
      log(`Failed to move rotated transcript aside: ${err instanceof Error ? err.message : String(err)}`);
    }
    return reason;
  }

  query(input: QueryInput): AgentQuery {
    if (!this.model?.trim()) {
      throw new Error('Claude Provider requires an explicit Runtime Route model; no SDK request was started');
    }
    const stream = new MessageStream();
    stream.push(input.prompt);

    const modelOverride = this.model.trim();

    const reviewProfile = input.executionProfile === 'review';
    const profile = input.executionProfile ?? 'normal';
    const bare = profile !== 'normal';
    const instructions = reviewProfile
      ? input.systemContext?.instructions
      : composeAgentInstructions(input.systemContext?.instructions);
    const usageBaseline = new ClaudeUsageBaselineTracker(
      input.continuation ? readCostStateBaseline(findTranscriptPath(input.continuation), input.continuation) : null,
    );
    const neutralSink = input.neutralEvents;
    const neutralTranslator = neutralSink ? new ClaudeNeutralEventTranslator() : null;
    const emitNeutral = async (raw: ClaudeNeutralRaw): Promise<void> => {
      if (!neutralSink || !neutralTranslator) return;
      try {
        for (const event of neutralTranslator.translate(raw, input.turnId ?? null)) await neutralSink.emit(event);
      } catch (err) {
        log(`Neutral event emit failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    const preToolUse: HookCallback = async (hookInput, toolUseId, options) => {
      const output = await preToolUseHook(hookInput, toolUseId, options);
      if ((output as { decision?: string }).decision !== 'block') {
        const i = hookInput as { tool_name?: string; tool_input?: unknown; tool_use_id?: string };
        await emitNeutral({
          kind: 'tool-dispatched',
          toolUseId: i.tool_use_id ?? toolUseId,
          toolName: i.tool_name ?? '',
          input: i.tool_input,
        });
      }
      return output;
    };
    const postToolUse: HookCallback = async (hookInput, toolUseId, options) => {
      const output = await postToolUseHook(hookInput, toolUseId, options);
      const i = hookInput as {
        hook_event_name?: string;
        tool_name?: string;
        tool_input?: unknown;
        tool_use_id?: string;
        tool_response?: unknown;
        error?: unknown;
      };
      await emitNeutral({
        kind: 'tool-finished',
        hookEventName: i.hook_event_name === 'PostToolUse' ? 'PostToolUse' : 'PostToolUseFailure',
        toolUseId: i.tool_use_id ?? toolUseId,
        toolName: i.tool_name ?? '',
        input: i.tool_input,
        response: i.hook_event_name === 'PostToolUse' ? i.tool_response : i.error,
      });
      return output;
    };
    const sdkResult = sdkQuery({
      prompt: stream,
      options: {
        cwd: input.cwd,
        ...claudePartialMessageOptions(input.textDeltas),
        model: modelOverride,
        additionalDirectories: this.additionalDirectories,
        resume: input.continuation,
        pathToClaudeCodeExecutable: resolveClaudeCodeExecutable(this.env),
        // `snapshot: false` keeps the append rendered on every launch. Agent SDK
        // 0.3.267 and later record a preset-plus-append prompt in the session
        // transcript and replay it on `resume`, ignoring a different append
        // until the next compaction.
        systemPrompt: instructions
          ? { type: 'preset' as const, preset: 'claude_code' as const, append: instructions, snapshot: false }
          : undefined,
        ...claudeToolOptions(profile, this.mcpServers, this.mcpServerToolAllow),
        env: this.env,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ...(this.effort !== undefined ? { effort: this.effort as any } : {}),
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        ...claudeHostLaunchOptions(bare, bare ? null : hostPluginDirOrReport()),
        agents: bare ? {} : agentDefs,
        hooks: reviewProfile
          ? {}
          : {
              PreToolUse: [{ hooks: [preToolUse] }],
              PostToolUse: [{ hooks: [postToolUse] }],
              PostToolUseFailure: [{ hooks: [postToolUse] }],
              PreCompact: [{ hooks: [createPreCompactHook(this.assistantName)] }],
              SessionStart: [{ matcher: 'compact', hooks: [createPostCompactHook()] }],
            },
      },
    });

    let aborted = false;
    const providerTurnInactivityTimeoutMs = this.turnInactivityTimeoutMs;
    const toolAllow = this.mcpServerToolAllow;
    const onSdkMessage = reviewProfile
      ? undefined
      : (message: unknown) => recordRuntimeRefusalsFromClaudeMessage(message, toolAllow);

    async function* translateEvents(): AsyncGenerator<ProviderEvent> {
      await emitNeutral({ kind: 'query-start' });
      let ended = false;
      try {
        for await (const event of translateClaudeSdkStreamWithInactivityTimeout(sdkResult, {
          timeoutMs: providerTurnInactivityTimeoutMs,
          isAborted: () => aborted,
          onSdkMessage,
        })) {
          const translated =
            event.type === 'result' && event.usage ? { ...event, usage: usageBaseline.attach(event.usage) } : event;
          if (translated.type === 'result') {
            ended = true;
            await emitNeutral({ kind: 'result', isError: translated.isError === true, usage: translated.usage });
          }
          yield translated;
        }
      } finally {
        if (!ended) await emitNeutral({ kind: 'stream-end', outcome: aborted ? 'interrupted' : 'error' });
      }
    }

    return {
      push: (msg) => stream.push(msg),
      end: () => stream.end(),
      events: translateEvents(),
      abort: () => {
        aborted = true;
        stream.end();
      },
    };
  }
}

registerProvider('claude', (opts) => new ClaudeProvider(opts));
