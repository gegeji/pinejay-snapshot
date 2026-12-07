import fs from 'fs';
import path from 'path';

import { isCapabilityAvailable } from '../../core/capabilities.js';
import { errToString, writeStructuredError } from '../../core/structured-events.js';
import {
  composeAgentInstructions,
  type MemoryNote,
  memoryNoteForThread,
  removeUserLevelInstructionFiles,
  resolveClaudeImports,
} from './agent-instructions.js';
import { type CodexTokenUsage, estimateCodexTurnCostUsd } from './codex-pricing.js';
import { createProviderLogger } from './provider-log.js';
import { registerProvider } from './provider-registry.js';
import {
  codexHandoffBytes,
  continueFromRollout,
  findCodexRolloutPath,
  handOffCodexThread,
  handoffReason,
  isUnsafeToResume,
} from './codex-handoff.js';
import type {
  AgentProvider,
  AgentQuery,
  ClassifiedError,
  CompactInput,
  CompactOutcome,
  McpServerConfig,
  ProviderErrorClassification,
  ProviderEvent,
  ProviderOptions,
  ProviderUsage,
  QueryInput,
} from './types.js';
import {
  type AppServer,
  type JsonRpcNotification,
  STALE_THREAD_RE,
  attachCodexAutoApproval,
  createCodexConfigOverrides,
  initializeCodexAppServer,
  isCodexConnectFatalLine,
  killCodexAppServer,
  spawnCodexAppServer,
  startCodexTurn,
  startOrResumeCodexThread,
  trustCodexGuardHook,
  verifyCodexGuardHook,
  verifyCodexMcpInventory,
  writeCodexMcpConfigToml,
} from './codex-app-server.js';
import { codexGuardHookCommand } from './codex-guard-hook.js';
import { recordRuntimeRefusalFromCodexStderr } from './mcp-tool-filter.js';
import { ToolGuardStartupError } from './types.js';
import { CodexNeutralEventTranslator, type CodexNeutralRaw, type NeutralAgentEventSink } from './neutral-events.js';
import {
  TURN_INACTIVITY_TIMEOUT_MS,
  resolveTurnInactivityTimeoutMs,
  turnInactivityTimeoutError,
} from './turn-inactivity.js';

export const resolveCodexTurnTimeoutMs = resolveTurnInactivityTimeoutMs;

const CODEX_CONNECT_FATAL_STREAK = 3;
const CODEX_CONNECT_FATAL_QUIET_MS = 90_000;

export class CodexConnectFatalError extends Error implements ClassifiedError {
  readonly classification: ProviderErrorClassification = 'network';
  constructor(message: string) {
    super(message);
    this.name = 'CodexConnectFatalError';
  }
}

const CONNECT_FATAL_MESSAGE =
  '⚠️ 模型后端连接暂时中断(容器到 chatgpt.com 的 DNS/网络解析失败),本轮已快速终止并将自动重试;若反复出现请检查容器网络与网关。';

export function classifyCodexTurnError(codexErrorInfo: unknown, message: string): ProviderErrorClassification {
  const info = (
    typeof codexErrorInfo === 'string'
      ? codexErrorInfo
      : codexErrorInfo && typeof codexErrorInfo === 'object'
        ? ['message', 'kind', 'error', 'code']
            .map((key) =>
              typeof (codexErrorInfo as Record<string, unknown>)[key] === 'string'
                ? (codexErrorInfo as Record<string, unknown>)[key]
                : '',
            )
            .filter(Boolean)
            .join(' ')
        : ''
  ).toLowerCase();
  const msg = message.toLowerCase();

  if (
    info.includes('usagelimit') ||
    msg.includes('usage limit') ||
    msg.includes('purchase more credits') ||
    msg.includes('quota') ||
    msg.includes('insufficient_quota')
  ) {
    return 'quota';
  }
  if (info.includes('ratelimit') || msg.includes('rate limit') || msg.includes('too many requests')) {
    return 'rate-limit';
  }
  if (
    info.includes('overload') ||
    info.includes('capacity') ||
    msg.includes('at capacity') ||
    msg.includes('overloaded') ||
    msg.includes('server is busy') ||
    msg.includes('currently busy')
  ) {
    return 'capacity';
  }
  if (
    info.includes('auth') ||
    msg.includes('unauthorized') ||
    msg.includes('sign in') ||
    msg.includes('invalid api key') ||
    msg.includes('authentication')
  ) {
    return 'auth';
  }
  if (
    info.includes('network') ||
    info.includes('connect') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('enotfound') ||
    msg.includes('econnrefused') ||
    msg.includes('eai_again') ||
    msg.includes('network') ||
    msg.includes('connection') ||
    msg.includes('stream disconnected before completion') ||
    msg.includes('websocket')
  ) {
    return 'network';
  }
  if (
    msg.includes('context window') ||
    msg.includes('context length') ||
    msg.includes('maximum context') ||
    msg.includes('prompt is too long') ||
    msg.includes('token limit')
  ) {
    return 'context-overflow';
  }
  if (
    msg.includes('usage polic') ||
    msg.includes('safety system') ||
    msg.includes('content management policy') ||
    msg.includes('flagged for') ||
    msg.includes('unsupported parameter') ||
    msg.includes('unknown parameter') ||
    msg.includes('unexpected parameter')
  ) {
    return 'client-error';
  }
  return 'unknown';
}

function classifiedError(message: string, classification: ProviderErrorClassification): ClassifiedError {
  const err = new Error(message) as Error & Partial<ClassifiedError>;
  err.classification = classification;
  return err as ClassifiedError;
}

export { resolveClaudeImports };

export function buildCodexThreadParams(input: {
  model: string;
  cwd: string;
  instructions?: string;
  executionProfile?: 'normal' | 'review' | 'mcp-only';
  env?: NodeJS.ProcessEnv;
}): {
  model: string;
  cwd: string;
  sandbox: string;
  approvalPolicy: string;
  personality: string;
  ephemeral?: boolean;
  config?: Record<string, unknown>;
  developerInstructions?: string;
  baseInstructions?: string;
} {
  return {
    model: input.model,
    cwd: input.cwd,
    sandbox:
      input.executionProfile === 'normal' || input.executionProfile === undefined ? 'danger-full-access' : 'read-only',
    approvalPolicy: 'never',
    personality: 'friendly',
    ...(input.executionProfile === 'review'
      ? {
          ephemeral: true,
          config: {
            project_doc_max_bytes: 0,
            sandbox_permissions: [],
            shell_environment_policy: {
              inherit: 'none',
              set: { PATH: '/usr/local/bin:/usr/bin:/bin' },
            },
            tools: { web_search: { mode: 'disabled' } },
            features: {
              shell_tool: false,
              unified_exec: false,
              code_mode: false,
              code_mode_only: false,
              image_generation: false,
              browser_use: false,
              browser_use_external: false,
              in_app_browser: false,
              computer_use: false,
              multi_agent: false,
              multi_agent_v2: false,
            },
          },
        }
      : !isCapabilityAvailable('browser', input.env ?? process.env)
        ? {
            // Codex restores a login-shell snapshot before native commands.
            // Its explicit environment policy is reapplied after that snapshot;
            // inheriting process.env alone loses our deployment refusal stub.
            config: {
              project_doc_max_bytes: 0,
              shell_environment_policy: { set: { PATH: (input.env ?? process.env).PATH } },
            },
          }
        : { config: { project_doc_max_bytes: 0 } }),
    developerInstructions:
      input.executionProfile === 'review' ? input.instructions : composeAgentInstructions(input.instructions),
  };
}

export function reviewCodexProcessEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allowed = [
    'HOME',
    'CODEX_HOME',
    'PATH',
    'USER',
    'LOGNAME',
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'HTTPS_PROXY',
    'https_proxy',
    'HTTP_PROXY',
    'http_proxy',
    'NO_PROXY',
    'no_proxy',
    'OPENAI_BASE_URL',
    'OPENAI_API_KEY',
  ] as const;
  return Object.fromEntries(allowed.flatMap((key) => (env[key] === undefined ? [] : [[key, env[key]]])));
}

const log = createProviderLogger('codex-provider');

export function codexHomeDir(): string {
  return process.env.CODEX_HOME || path.join(process.env.HOME || '/home/node', '.codex');
}

const GUARD_FAILURE_DETAIL_CHARS = 800;

const HANDOFF_ACTIVITY_MS = 5_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function guardFailureDetail(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, GUARD_FAILURE_DETAIL_CHARS);
}

async function ensureGuardHookTrusted(command: string, cwd: string, configOverrides: string[]): Promise<void> {
  const attempts: string[] = [];
  for (let attempt = 1; ; attempt += 1) {
    try {
      await trustCodexGuardHook(command, { cwd, configOverrides });
      return;
    } catch (err) {
      const detail = guardFailureDetail(err);
      log(`Codex guard hook check failed (attempt ${attempt}): ${detail}`);
      attempts.push(detail);
      if (attempt === 2) throw new ToolGuardStartupError('codex', attempts);
    }
  }
}

let guardStartRecorded = false;

function recordGuardStarted(): void {
  if (guardStartRecorded) return;
  guardStartRecorded = true;
  writeStructuredError({
    severity: 'info',
    summary: 'Tool-call guard started',
    detail: { kind: 'agent.tool-guard-started', provider: 'codex' },
  });
}

export class CodexProvider implements AgentProvider {
  readonly supportsNativeSlashCommands = false;

  private readonly mcpServers: Record<string, McpServerConfig>;
  private readonly mcpServerToolAllow: Record<string, string[]>;
  private readonly model: string | null;
  private readonly turnTimeoutMs: number;

  constructor(options: ProviderOptions = {}) {
    this.mcpServers = options.mcpServers ?? {};
    this.mcpServerToolAllow = options.mcpServerToolAllow ?? {};
    const configuredModel = options.env?.CODEX_MODEL;
    this.model = typeof configuredModel === 'string' && configuredModel.trim() !== '' ? configuredModel.trim() : null;
    this.turnTimeoutMs = resolveTurnInactivityTimeoutMs(options.turnInactivityTimeoutMs ?? options.codexTurnTimeoutMs);
  }

  isSessionInvalid(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    return STALE_THREAD_RE.test(msg);
  }

  async compactContinuation(input: CompactInput): Promise<CompactOutcome> {
    if (!this.model) throw new Error('Codex Provider requires an explicit Runtime Route model');
    const rolloutPath = findCodexRolloutPath(codexHomeDir(), input.continuation);
    if (!rolloutPath) throw new Error('the conversation transcript was not found');
    writeCodexMcpConfigToml({});
    const server = spawnCodexAppServer(createCodexConfigOverrides());
    attachCodexAutoApproval(server, 'review');
    try {
      await initializeCodexAppServer(server);
      for (const removed of removeUserLevelInstructionFiles()) log(`Removed user-level instruction file ${removed}`);
      const threadParams = buildCodexThreadParams({
        model: this.model,
        cwd: input.cwd,
        instructions: input.systemContext?.instructions,
      });
      const base = { threadId: input.continuation, rolloutPath, threadParams };
      const result = isUnsafeToResume(rolloutPath, codexHandoffBytes())
        ? await continueFromRollout(server, base)
        : await (async () => {
            const resumed = await startOrResumeCodexThread(server, input.continuation, threadParams);
            if (resumed !== input.continuation) throw new Error('the conversation could not be resumed');
            return handOffCodexThread(server, {
              ...base,
              timeoutMs: this.turnTimeoutMs,
              requireCompaction: true,
              onActivity: input.onActivity,
            });
          })();
      memoryNoteForThread(result.threadId, false, codexHomeDir(), input.cwd);
      return { continuation: result.threadId };
    } finally {
      killCodexAppServer(server);
    }
  }

  query(input: QueryInput): AgentQuery {
    if (!this.model) {
      throw new Error('Codex Provider requires an explicit Runtime Route model; no SDK request was started');
    }
    const routeModel = this.model;
    const pending: string[] = [];
    let waiting: (() => void) | null = null;
    let ended = false;
    let aborted = false;
    const abortController = new AbortController();
    const kick = (): void => {
      waiting?.();
    };

    pending.push(input.prompt);

    const self = this;

    async function* gen(): AsyncGenerator<ProviderEvent> {
      const reviewProfile = input.executionProfile === 'review';
      const guardHookCommand = reviewProfile ? undefined : codexGuardHookCommand();
      writeCodexMcpConfigToml(reviewProfile ? {} : self.mcpServers, {
        toolAllow: reviewProfile ? undefined : self.mcpServerToolAllow,
        guardHookCommand,
      });
      const configOverrides = [...createCodexConfigOverrides(), ...(guardHookCommand ? ['features.hooks=true'] : [])];
      if (guardHookCommand) await ensureGuardHookTrusted(guardHookCommand, input.cwd, configOverrides);
      const server = spawnCodexAppServer(configOverrides, reviewProfile ? reviewCodexProcessEnv() : undefined);
      attachCodexAutoApproval(server, reviewProfile ? 'review' : 'normal');
      if (!reviewProfile) {
        // Codex refuses a call to a tool outside `enabled_tools` itself; only its stderr shows it.
        const toolAllow = self.mcpServerToolAllow;
        server.stderrHandlers.push((line) => recordRuntimeRefusalFromCodexStderr(line, toolAllow));
      }

      let threadId: string | undefined = input.continuation;
      let initYielded = false;

      try {
        await initializeCodexAppServer(server);
        if (guardHookCommand) {
          try {
            await verifyCodexGuardHook(server, guardHookCommand, input.cwd);
          } catch (err) {
            throw new ToolGuardStartupError('codex', [guardFailureDetail(err)]);
          }
        }

        if (input.executionProfile !== 'review') {
          for (const removed of removeUserLevelInstructionFiles())
            log(`Removed user-level instruction file ${removed}`);
        }

        const threadParams = buildCodexThreadParams({
          model: routeModel,
          cwd: input.cwd,
          instructions: input.systemContext?.instructions,
          executionProfile: input.executionProfile,
        });

        const continuedThreadId = threadId;
        let carried: string | null = null;
        if (!reviewProfile && threadId) {
          const rolloutPath = findCodexRolloutPath(codexHomeDir(), threadId);
          if (rolloutPath && isUnsafeToResume(rolloutPath, codexHandoffBytes())) {
            try {
              carried = (await continueFromRollout(server, { threadId, rolloutPath, threadParams })).threadId;
            } catch (err) {
              log(`Transcript too large to resume and no hand-off possible, resuming anyway: ${errToString(err)}`);
            }
          }
        }
        threadId = carried ?? (await startOrResumeCodexThread(server, threadId, threadParams));
        try {
          await verifyCodexMcpInventory(server, threadId, Object.keys(reviewProfile ? {} : self.mcpServers));
        } catch (err) {
          throw new ToolGuardStartupError('codex', [guardFailureDetail(err)]);
        }
        if (guardHookCommand) recordGuardStarted();

        if (carried) {
          initYielded = true;
          yield { type: 'init', continuation: carried };
          yield { type: 'compacted', text: 'Context continued in a new transcript from its last compaction.' };
        } else if (!reviewProfile && threadId === continuedThreadId) {
          const rolloutPath = findCodexRolloutPath(codexHomeDir(), threadId!);
          const reason = handoffReason(rolloutPath, codexHandoffBytes());
          if (reason && rolloutPath) {
            log(`Handing off codex thread ${threadId}: ${reason}`);
            const handoff = handOffCodexThread(server, {
              threadId: threadId!,
              rolloutPath,
              threadParams,
              timeoutMs: self.turnTimeoutMs,
              requireCompaction: false,
            });
            let settled = false;
            const done = handoff.then(
              () => undefined,
              () => undefined,
            );
            void done.then(() => {
              settled = true;
            });
            const abortedWait = new Promise<void>((resolve) =>
              abortController.signal.addEventListener('abort', () => resolve(), { once: true }),
            );
            while (!settled) {
              await Promise.race([done, abortedWait, sleep(HANDOFF_ACTIVITY_MS)]);
              if (aborted) return;
              if (!settled) yield { type: 'activity' };
            }
            try {
              const result = await handoff;
              threadId = result.threadId;
              initYielded = true;
              yield { type: 'init', continuation: threadId };
              yield {
                type: 'compacted',
                text: `Context compacted into a new transcript (${reason}${result.compacted ? '' : ', from the last compaction'}).`,
              };
            } catch (err) {
              log(`Transcript hand-off failed, continuing the current thread: ${errToString(err)}`);
            }
          }
        }
        const memoryNote =
          input.executionProfile === 'review'
            ? null
            : memoryNoteForThread(threadId, threadId === continuedThreadId, codexHomeDir(), input.cwd);
        let memoryNoteText = memoryNote?.text ?? null;

        while (!aborted) {
          while (pending.length === 0 && !ended && !aborted) {
            await new Promise<void>((resolve) => {
              waiting = resolve;
            });
            waiting = null;
          }
          if (aborted) return;
          if (pending.length === 0 && ended) return;

          const message = pending.shift()!;
          const carriesMemoryNote = memoryNoteText !== null;
          const text = carriesMemoryNote ? `${memoryNoteText}\n\n---\n\n${message}` : message;
          memoryNoteText = null;

          const turnEvents = runOneTurn(
            server,
            threadId!,
            text,
            routeModel,
            input.cwd,
            () => initYielded,
            () => {
              initYielded = true;
            },
            {
              timeoutMs: self.turnTimeoutMs,
              signal: abortController.signal,
              outputSchema: input.outputSchema,
              neutralEvents: input.neutralEvents,
              turnId: input.turnId ?? null,
              textDeltas: input.textDeltas === true,
            },
          );
          yield* carriesMemoryNote && memoryNote ? withMemoryNoteCommit(turnEvents, memoryNote) : turnEvents;
        }
      } finally {
        killCodexAppServer(server);
      }
    }

    return {
      push: (message: string) => {
        pending.push(message);
        kick();
      },
      end: () => {
        ended = true;
        kick();
      },
      abort: () => {
        aborted = true;
        abortController.abort();
        kick();
      },
      events: gen(),
    };
  }
}

export interface CodexTokenUsageBreakdown extends CodexTokenUsage {
  totalTokens: number;
}

export interface CodexTokenUsageSnapshot {
  last: CodexTokenUsageBreakdown;
  requests: CodexTokenUsageBreakdown[];
  total: CodexTokenUsageBreakdown | null;
  modelContextWindow: number | null;
  rawUsage: Record<string, unknown>;
}

export function accumulateCodexTokenUsage(
  prior: CodexTokenUsageSnapshot | null,
  next: CodexTokenUsageSnapshot,
): CodexTokenUsageSnapshot {
  if (!prior) return next;
  return {
    ...next,
    requests: [...prior.requests, ...next.requests],
    last: {
      totalTokens: prior.last.totalTokens + next.last.totalTokens,
      inputTokens: prior.last.inputTokens + next.last.inputTokens,
      cachedInputTokens: prior.last.cachedInputTokens + next.last.cachedInputTokens,
      outputTokens: prior.last.outputTokens + next.last.outputTokens,
      reasoningOutputTokens: prior.last.reasoningOutputTokens + next.last.reasoningOutputTokens,
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function numberField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function optionalNumberField(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseCodexTokenUsageBreakdown(record: Record<string, unknown>): CodexTokenUsageBreakdown {
  return {
    totalTokens: numberField(record, 'totalTokens'),
    inputTokens: numberField(record, 'inputTokens'),
    cachedInputTokens: numberField(record, 'cachedInputTokens'),
    outputTokens: numberField(record, 'outputTokens'),
    reasoningOutputTokens: numberField(record, 'reasoningOutputTokens'),
  };
}

export function captureCodexTokenUsage(rawParams: unknown): CodexTokenUsageSnapshot | null {
  const params = asRecord(rawParams);
  const tokenUsage = params ? asRecord(params.tokenUsage) : null;
  const last = tokenUsage ? asRecord(tokenUsage.last) : null;
  if (!params || !tokenUsage || !last) return null;

  const total = asRecord(tokenUsage.total);
  const request = parseCodexTokenUsageBreakdown(last);
  return {
    last: request,
    requests: [request],
    total: total ? parseCodexTokenUsageBreakdown(total) : null,
    modelContextWindow: optionalNumberField(tokenUsage, 'modelContextWindow'),
    rawUsage: JSON.parse(JSON.stringify(params)) as Record<string, unknown>,
  };
}

export function buildCodexUsage(model: string, snapshot: CodexTokenUsageSnapshot | null): ProviderUsage | undefined {
  if (!snapshot) return undefined;
  const u = snapshot.last;
  const costUsd = estimateCodexTurnCostUsd(model, snapshot.requests);
  if (costUsd === null) {
    log(`codex cost not estimated for model="${model}" (no price-table rate)`);
  }
  return {
    provider: 'codex',
    tokensIn: u.inputTokens,
    tokensOut: u.outputTokens,
    costUsd,
    costEstimated: true,
    breakdown: [
      { key: 'total_tokens', label: 'Total', value: u.totalTokens },
      { key: 'input_tokens', label: 'Input', value: u.inputTokens },
      { key: 'cached_input_tokens', label: 'Cached input', value: u.cachedInputTokens },
      { key: 'output_tokens', label: 'Output', value: u.outputTokens },
      { key: 'reasoning_output_tokens', label: 'Reasoning', value: u.reasoningOutputTokens },
      ...(snapshot.modelContextWindow === null
        ? []
        : [{ key: 'model_context_window', label: 'Context window', value: snapshot.modelContextWindow }]),
    ],
    rawUsage: snapshot.rawUsage,
    modelId: model,
  };
}

interface CodexImageGenerationItem {
  id?: string;
  type?: string;
  status?: string;
  result?: string;
  savedPath?: string | null;
}

const MAX_CODEX_GENERATED_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_CODEX_GENERATED_IMAGE_BASE64_BYTES = Math.ceil(MAX_CODEX_GENERATED_IMAGE_BYTES / 3) * 4;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isInsideRoot(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

export function materializeCodexGeneratedImage(
  item: CodexImageGenerationItem,
  cwd: string,
): Extract<ProviderEvent, { type: 'generated-image' }> | { error: string } {
  if (item.status !== 'completed') return { error: `image item status is ${item.status ?? 'missing'}` };

  const generatedRoot = path.join(codexHomeDir(), 'generated_images');
  if (typeof item.savedPath === 'string' && item.savedPath) {
    try {
      const canonicalRoot = fs.realpathSync(generatedRoot);
      const canonicalFile = fs.realpathSync(item.savedPath);
      if (isInsideRoot(canonicalFile, canonicalRoot) && fs.statSync(canonicalFile).isFile()) {
        return { type: 'generated-image', path: canonicalFile, filename: path.basename(canonicalFile) };
      }
    } catch {}
  }

  const encoded = typeof item.result === 'string' ? item.result.trim() : '';
  if (!encoded) return { error: 'completed image item has neither a trusted savedPath nor image bytes' };
  if (encoded.length > MAX_CODEX_GENERATED_IMAGE_BASE64_BYTES) {
    return { error: 'generated image exceeds the 32 MiB decoded size limit' };
  }
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    return { error: 'generated image result is not valid base64' };
  }

  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_CODEX_GENERATED_IMAGE_BYTES) {
    return { error: 'generated image bytes are empty or exceed the 32 MiB limit' };
  }
  if (bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    return { error: 'generated image result is not a PNG' };
  }

  const safeItemId = (item.id ?? 'unknown').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 96) || 'unknown';
  const outputDir = path.resolve(cwd, 'generated-images');
  const outputPath = path.join(outputDir, `codex-generated-${safeItemId}.png`);
  try {
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(outputPath, bytes, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    return { error: `failed to persist generated image fallback: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { type: 'generated-image', path: outputPath, filename: path.basename(outputPath) };
}

async function* runOneTurn(
  server: AppServer,
  threadId: string,
  inputText: string,
  model: string,
  cwd: string,
  hasInit: () => boolean,
  markInit: () => void,
  options: {
    timeoutMs?: number;
    connectFatalStreak?: number;
    connectFatalQuietMs?: number;
    signal?: AbortSignal;
    outputSchema?: Record<string, unknown>;
    neutralEvents?: NeutralAgentEventSink;
    turnId?: string | null;
    textDeltas?: boolean;
  } = {},
): AsyncGenerator<ProviderEvent> {
  const turnState: { error: Error | null } = { error: null };
  let completedText = '';
  const streamedText = new Map<string, string>();
  const itemPhase = new Map<string, string>();
  let previewItemId: string | null = null;
  let turnDone = false;
  let terminalErrorEmitted = false;
  let terminalErrorMessage: string | undefined;
  let tokenUsageSnapshot: CodexTokenUsageSnapshot | null = null;
  const timeoutMs = options.timeoutMs ?? TURN_INACTIVITY_TIMEOUT_MS;
  const connectFatalStreakThreshold = options.connectFatalStreak ?? CODEX_CONNECT_FATAL_STREAK;
  const connectFatalQuietMs = options.connectFatalQuietMs ?? CODEX_CONNECT_FATAL_QUIET_MS;
  let lastActivityAt = Date.now();
  let connectFatalStreak = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const buffer: ProviderEvent[] = [];
  let waker: (() => void) | null = null;
  const kick = (): void => {
    waker?.();
    waker = null;
  };
  let externallyAborted = false;
  const onExternalAbort = (): void => {
    externallyAborted = true;
    turnDone = true;
    kick();
  };
  const armIdleTimer = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      turnState.error = turnInactivityTimeoutError(timeoutMs);
      turnDone = true;
      kick();
    }, timeoutMs);
  };
  const markActivityNow = (): void => {
    lastActivityAt = Date.now();
    connectFatalStreak = 0;
    armIdleTimer();
  };

  const neutralSink = options.neutralEvents;
  const neutralTranslator = neutralSink ? new CodexNeutralEventTranslator() : null;
  let neutralChain: Promise<void> = Promise.resolve();
  let neutralEnded = false;
  const emitNeutral = (raw: CodexNeutralRaw): Promise<void> => {
    if (!neutralSink || !neutralTranslator) return neutralChain;
    const events = neutralTranslator.translate(raw, options.turnId ?? null);
    if (events.some((event) => event.type === 'turn_end')) neutralEnded = true;
    neutralChain = neutralChain.then(async () => {
      for (const event of events) {
        try {
          await neutralSink.emit(event);
        } catch {}
      }
    });
    return neutralChain;
  };
  const deliveredImageItemIds = new Set<string>();

  const emitTerminalError = (message: string | undefined, codexErrorInfo: string | undefined): void => {
    if (terminalErrorEmitted) return;
    terminalErrorEmitted = true;
    const msg = message?.trim() || 'Turn failed';
    terminalErrorMessage = msg;
    buffer.push({
      type: 'error',
      message: msg,
      classification: classifyCodexTurnError(codexErrorInfo, msg),
      model,
      requestId: threadId,
    });
  };

  const handler = (n: JsonRpcNotification): void => {
    const method = n.method;
    const params = n.params;

    buffer.push({ type: 'activity' });
    markActivityNow();

    switch (method) {
      case 'thread/started': {
        const thread = params.thread as { id?: string } | undefined;
        if (thread?.id && !hasInit()) {
          markInit();
          buffer.push({ type: 'init', continuation: thread.id });
        }
        break;
      }
      case 'item/agentMessage/delta': {
        const delta = params.delta as string;
        const itemId = typeof params.itemId === 'string' ? params.itemId : '';
        if (delta && itemPhase.get(itemId) !== 'commentary') {
          streamedText.set(itemId, (streamedText.get(itemId) ?? '') + delta);
          if (options.textDeltas) {
            const restart = previewItemId !== null && previewItemId !== itemId;
            previewItemId = itemId;
            buffer.push(restart ? { type: 'text-delta', text: delta, restart } : { type: 'text-delta', text: delta });
          }
        }
        break;
      }
      case 'turn/started':
      case 'item/started': {
        const started = params.item as { type?: string; id?: string; phase?: string | null } | undefined;
        if (started?.type === 'agentMessage' && started.id && started.phase) itemPhase.set(started.id, started.phase);
        void emitNeutral(n);
        break;
      }
      case 'item/completed': {
        const item = params.item as (CodexImageGenerationItem & { text?: string; phase?: string | null }) | undefined;
        if (item?.type === 'agentMessage') {
          const key = item.id ?? '';
          const phase = item.phase ?? itemPhase.get(key);
          const streamed = streamedText.get(key);
          streamedText.delete(key);
          if (phase === 'commentary') {
            log(
              `Dropped commentary agent message from the turn result (${(item.text ?? streamed ?? '').length} chars)`,
            );
          } else {
            const text = item.text || streamed;
            if (text) completedText = text;
          }
        }
        if (item?.type === 'imageGeneration') {
          const duplicate = Boolean(item.id && deliveredImageItemIds.has(item.id));
          if (!duplicate) {
            if (item.id) deliveredImageItemIds.add(item.id);
            const materialized = materializeCodexGeneratedImage(item, cwd);
            if ('error' in materialized) {
              buffer.push({
                type: 'error',
                message: `Codex native image could not be prepared for delivery${item.id ? ` (${item.id})` : ''}: ${materialized.error}`,
                classification: 'client-error',
                model,
                requestId: threadId,
              });
            } else {
              buffer.push(materialized);
            }
          }
        }
        void emitNeutral(n);
        break;
      }
      case 'thread/tokenUsage/updated': {
        const captured = captureCodexTokenUsage(params);
        if (captured) tokenUsageSnapshot = accumulateCodexTokenUsage(tokenUsageSnapshot, captured);
        break;
      }
      case 'turn/completed': {
        const turn = params.turn as
          { status?: string; error?: { message?: string; codexErrorInfo?: string } } | undefined;
        if (turn?.status === 'failed') {
          emitTerminalError(turn.error?.message, turn.error?.codexErrorInfo);
        }
        turnDone = true;
        break;
      }
      case 'turn/failed': {
        const e = params.error as { message?: string } | undefined;
        const msg = e?.message || 'Turn failed';
        turnState.error = classifiedError(msg, classifyCodexTurnError(undefined, msg));
        turnDone = true;
        break;
      }
      case 'error': {
        const e = params.error as { message?: string; codexErrorInfo?: string } | undefined;
        if (params.willRetry === true) {
          const msg = e?.message?.trim() || 'Turn retrying';
          const classification = classifyCodexTurnError(e?.codexErrorInfo, msg);
          buffer.push({
            type: 'error',
            message: msg,
            classification: classification === 'unknown' ? 'network' : classification,
            retryInFlight: true,
            model,
            requestId: threadId,
          });
        } else {
          emitTerminalError(e?.message, e?.codexErrorInfo);
        }
        break;
      }
      case 'thread/status/changed': {
        const status = params.status as { type?: string } | string | undefined;
        const statusType = typeof status === 'string' ? status : status?.type;
        if (statusType) buffer.push({ type: 'progress', message: `status: ${statusType}` });
        break;
      }
      default:
        break;
    }

    kick();
  };

  server.notificationHandlers.push(handler);

  const fatalHandler = (err: Error): void => {
    turnState.error = err;
    turnDone = true;
    kick();
  };
  server.fatalHandlers.push(fatalHandler);
  if (server.fatalError) fatalHandler(server.fatalError);

  const stderrHandler = (line: string): void => {
    if (turnDone) return;
    if (!isCodexConnectFatalLine(line)) {
      connectFatalStreak = 0;
      return;
    }
    if (Date.now() - lastActivityAt < connectFatalQuietMs) return;
    connectFatalStreak += 1;
    if (connectFatalStreak >= connectFatalStreakThreshold) {
      turnState.error = new CodexConnectFatalError(CONNECT_FATAL_MESSAGE);
      turnDone = true;
      kick();
    }
  };
  server.stderrHandlers.push(stderrHandler);

  try {
    if (options.signal) {
      if (options.signal.aborted) onExternalAbort();
      else options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    if (!hasInit()) {
      markInit();
      buffer.push({ type: 'init', continuation: threadId });
    }

    markActivityNow();
    await startCodexTurn(server, { threadId, inputText, model, cwd, outputSchema: options.outputSchema });
    markActivityNow();
    void emitNeutral({ method: 'nanoclaw/turn-started' });

    while (true) {
      while (buffer.length > 0) {
        const ev = buffer.shift()!;
        yield ev;
      }
      if (turnDone) break;
      await new Promise<void>((resolve) => {
        waker = resolve;
      });
      waker = null;
    }

    if (externallyAborted) return;

    while (buffer.length > 0) yield buffer.shift()!;

    if (turnState.error) {
      throw turnState.error;
    }

    const resultText = completedText + [...streamedText.values()].join('');
    const hasResultText = resultText.length > 0;
    const usage = buildCodexUsage(model, tokenUsageSnapshot);
    const isError = terminalErrorEmitted && !hasResultText;
    await emitNeutral({ method: 'nanoclaw/turn-ended', outcome: isError ? 'error' : 'success', usage });
    yield {
      type: 'result',
      text: hasResultText ? resultText : terminalErrorEmitted ? (terminalErrorMessage ?? 'Turn failed') : null,
      usage,
      isError,
    };
  } finally {
    if (!neutralEnded) {
      await emitNeutral({ method: 'nanoclaw/turn-ended', outcome: externallyAborted ? 'interrupted' : 'error' });
    }
    options.signal?.removeEventListener('abort', onExternalAbort);
    if (timer) clearTimeout(timer);
    const idx = server.notificationHandlers.indexOf(handler);
    if (idx >= 0) server.notificationHandlers.splice(idx, 1);
    const fatalIdx = server.fatalHandlers.indexOf(fatalHandler);
    if (fatalIdx >= 0) server.fatalHandlers.splice(fatalIdx, 1);
    const stderrIdx = server.stderrHandlers.indexOf(stderrHandler);
    if (stderrIdx >= 0) server.stderrHandlers.splice(stderrIdx, 1);
  }
}

export async function* withMemoryNoteCommit(
  events: AsyncGenerator<ProviderEvent>,
  note: MemoryNote,
): AsyncGenerator<ProviderEvent> {
  let failed = false;
  for await (const event of events) {
    if (event.type === 'error' && event.retryInFlight !== true) failed = true;
    if (event.type === 'result' && !event.isError && !failed) note.commit();
    yield event;
  }
}

export const runOneTurnForTest = runOneTurn;

registerProvider('codex', (opts) => new CodexProvider(opts));
