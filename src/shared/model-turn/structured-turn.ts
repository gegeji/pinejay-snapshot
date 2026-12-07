import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import {
  query as sdkQuery,
  type Options,
  type SDKMessage,
  type SDKUserMessage,
  type SpawnedProcess,
} from '@anthropic-ai/claude-agent-sdk';

export interface StructuredTurnCredential {
  baseUrl: string | undefined;
  bearer: string | undefined;
}

export const SYSTEM_ENV_KEYS = [
  'PATH',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
] as const;

export function structuredTurnEnv(
  credential: StructuredTurnCredential,
  scratchDir: string,
  source: Record<string, string | undefined>,
): Record<string, string> | null {
  const baseUrl = credential.baseUrl?.trim();
  const token = credential.bearer?.trim();
  if (!baseUrl || !token) return null;
  const env: Record<string, string> = {};
  for (const key of SYSTEM_ENV_KEYS) {
    const value = source[key];
    if (typeof value === 'string') env[key] = value;
  }
  return {
    ...env,
    HOME: scratchDir,
    CLAUDE_CONFIG_DIR: scratchDir,
    ANTHROPIC_BASE_URL: baseUrl,
    CLAUDE_CODE_OAUTH_TOKEN: token,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}

export type StructuredTurnQuery = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: Options;
}) => AsyncIterable<SDKMessage>;

export type StructuredTurnProcess = SpawnedProcess & { stderr?: Readable | null };

export type StructuredTurnSpawn = (
  command: string,
  args: string[],
  options: { cwd?: string; env: Record<string, string | undefined> },
) => StructuredTurnProcess;

const spawnTurnProcess: StructuredTurnSpawn = (command, args, options) =>
  spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] });

export type StructuredTurnContent = SDKUserMessage['message']['content'];

export interface StructuredTurnRequest {
  label: string;
  model: string;
  content: StructuredTurnContent;
  reasoningEffort?: Options['effort'];
  schema: Record<string, unknown>;
  env: (scratchDir: string) => Record<string, string>;
  timeoutMs: number;
  idleTimeoutMs?: number;
  activity?: TurnActivity;
  onUsage?: (usage: {
    inputTokens: number | null;
    cachedInputTokens: number | null;
    outputTokens: number | null;
    reasoningOutputTokens: number | null;
  }) => void;
  scratchPrefix: string;
  signal?: AbortSignal;
  executable?: string;
  queryImpl?: StructuredTurnQuery;
  spawnImpl?: StructuredTurnSpawn;
}

function waitForExit(child: StructuredTurnProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode) return Promise.resolve();
  return new Promise((resolve) => child.once('exit', () => resolve()));
}

export async function runStructuredTurn(request: StructuredTurnRequest): Promise<unknown> {
  const { label } = request;
  const activity = request.activity ?? new TurnActivity();
  const queryImpl = request.queryImpl ?? (sdkQuery as unknown as StructuredTurnQuery);
  const spawnImpl = request.spawnImpl ?? spawnTurnProcess;
  const directory = mkdtempSync(join(tmpdir(), request.scratchPrefix));
  const abortController = new AbortController();
  let child: StructuredTurnProcess | undefined;
  let stderrTail = '';
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const idle = watchTurnIdle(() => activity.lastActivityAt, request.idleTimeoutMs);
  let onAbort: (() => void) | undefined;
  try {
    const env = request.env(directory);
    if (request.signal?.aborted) throw new Error(`${label} was stopped`);
    const conversation = (async function* (): AsyncGenerator<SDKUserMessage> {
      yield {
        type: 'user',
        parent_tool_use_id: null,
        message: { role: 'user', content: request.content },
      };
    })();
    const run = (async (): Promise<unknown> => {
      let upstreamError: string | undefined;
      for await (const message of queryImpl({
        prompt: conversation,
        options: {
          model: request.model,
          ...(request.reasoningEffort !== undefined && { effort: request.reasoningEffort }),
          cwd: directory,
          env,
          ...(request.executable ? { pathToClaudeCodeExecutable: request.executable } : {}),
          tools: [],
          allowedTools: [],
          mcpServers: {},
          agents: {},
          hooks: {},
          strictMcpConfig: true,
          managedSettings: { disableAllHooks: true },
          settingSources: [],
          persistSession: false,
          includePartialMessages: true,
          maxTurns: 3,
          permissionMode: 'bypassPermissions',
          allowDangerouslySkipPermissions: true,
          outputFormat: { type: 'json_schema', schema: request.schema },
          abortController,
          spawnClaudeCodeProcess: (spawnOptions) => {
            const spawned = spawnImpl(spawnOptions.command, spawnOptions.args, {
              cwd: spawnOptions.cwd,
              env: spawnOptions.env,
            });
            spawned.stderr?.on('data', (chunk: Buffer | string) => {
              stderrTail = (stderrTail + String(chunk)).slice(-300);
            });
            if (request.activity || request.idleTimeoutMs !== undefined) spawned.stdout?.on('data', activity.mark);
            child = spawned;
            return spawned;
          },
        },
      })) {
        activity.mark();
        if (message.type === 'assistant' && message.error) upstreamError = message.error;
        if (message.type !== 'result') continue;
        if (message.usage)
          request.onUsage?.({
            inputTokens:
              message.usage.input_tokens == null
                ? null
                : message.usage.input_tokens +
                  (message.usage.cache_creation_input_tokens ?? 0) +
                  (message.usage.cache_read_input_tokens ?? 0),
            cachedInputTokens: message.usage.cache_read_input_tokens ?? null,
            outputTokens: message.usage.output_tokens ?? null,
            reasoningOutputTokens: message.usage.output_tokens_details?.thinking_tokens ?? null,
          });
        if (message.subtype !== 'success' || message.is_error) {
          const detail = message.subtype === 'success' ? message.result : (message.errors ?? []).join(': ');
          throw new Error(
            `${label} failed${message.subtype !== 'success' ? ' (' + message.subtype + ')' : ''}${upstreamError ? ` (${upstreamError})` : ''}: ${String(detail).slice(-300)}`,
          );
        }
        return message.structured_output;
      }
      throw new Error(
        `${label} ended without a result${upstreamError ? ` (${upstreamError})` : ''}` +
          `${stderrTail.trim() ? ': ' + stderrTail.trim() : ''}`,
      );
    })();
    run.catch(() => undefined);
    const outcome = await Promise.race([
      idle.stalled,
      run.then((output) => ({ output, ended: null })),
      new Promise<{ ended: 'timeout' }>((resolve) => {
        timeout = setTimeout(() => resolve({ ended: 'timeout' }), request.timeoutMs);
      }),
      new Promise<{ ended: 'stopped' }>((resolve) => {
        onAbort = () => resolve({ ended: 'stopped' });
        request.signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
    if (outcome.ended) {
      abortController.abort();
      if (child) {
        const exited = waitForExit(child);
        child.kill('SIGKILL');
        await exited;
      }
      if (outcome.ended === 'stalled')
        throw new Error(`${label} stalled (no output for ${request.idleTimeoutMs! / 1000}s)`);
      throw new Error(outcome.ended === 'timeout' ? `${label} timed out` : `${label} was stopped`);
    }
    return outcome.output;
  } finally {
    idle.stop();
    if (timeout) clearTimeout(timeout);
    if (onAbort) request.signal?.removeEventListener('abort', onAbort);
    rmSync(directory, { recursive: true, force: true });
  }
}

export class TurnActivity {
  lastActivityAt = Date.now();
  private longestGap = 0;

  get maxIdleMs(): number {
    return Math.max(this.longestGap, Date.now() - this.lastActivityAt);
  }

  mark = (): void => {
    const now = Date.now();
    this.longestGap = Math.max(this.longestGap, now - this.lastActivityAt);
    this.lastActivityAt = now;
  };
}

export function watchTurnIdle(lastActivityAt: () => number, idleTimeoutMs?: number) {
  let timer: NodeJS.Timeout | undefined;
  const stalled = new Promise<{ ended: 'stalled' }>((resolve) => {
    if (idleTimeoutMs === undefined) return;
    const check = () => {
      const remaining = lastActivityAt() + idleTimeoutMs - Date.now();
      if (remaining <= 0) resolve({ ended: 'stalled' });
      else timer = setTimeout(check, remaining);
    };
    check();
  });
  return { stalled, stop: () => clearTimeout(timer) };
}
