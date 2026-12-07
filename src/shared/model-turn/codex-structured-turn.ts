import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SYSTEM_ENV_KEYS, TurnActivity, watchTurnIdle, type StructuredTurnCredential } from './structured-turn.js';

export const CODEX_TURN_DISABLED_FEATURES = [
  'shell_tool',
  'unified_exec',
  'shell_snapshot',
  'code_mode',
  'code_mode_only',
  'code_mode_host',
  'view_image',
  'image_generation',
  'multi_agent',
  'multi_agent_v2',
  'plugins',
  'remote_plugin',
  'apps',
  'browser_use',
  'browser_use_external',
  'in_app_browser',
  'computer_use',
  'hooks',
  'goals',
  'memories',
  'tool_suggest',
  'skill_search',
  'skill_mcp_dependency_install',
  'sleep_tool',
] as const;

const TOOL_ITEM_TYPES = new Set([
  'command_execution',
  'file_change',
  'mcp_tool_call',
  'web_search',
  'collab_tool_call',
  'image_generation',
]);

export type CodexTurnSpawn = (
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string> },
) => ChildProcess;

const spawnCodex: CodexTurnSpawn = (command, args, options) =>
  spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });

export function defaultCodexLauncher(): string {
  return createRequire(import.meta.url).resolve('@openai/codex/bin/codex.js');
}

export interface CodexTurnUsage {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningOutputTokens: number | null;
}

export interface CodexStructuredTurnRequest {
  label: string;
  model: string;
  reasoningEffort: 'low' | 'medium' | 'high' | 'xhigh';
  prompt: string;
  images: Buffer[];
  schema: Record<string, unknown>;
  credential: StructuredTurnCredential;
  env: Record<string, string | undefined>;
  egressProxy?: string;
  timeoutMs: number;
  idleTimeoutMs?: number;
  activity?: TurnActivity;
  scratchPrefix: string;
  signal?: AbortSignal;
  launcher?: string;
  spawnImpl?: CodexTurnSpawn;
  onUsage?: (usage: CodexTurnUsage) => void;
}

interface CodexProxyCredential {
  outletUrl: string;
  bearer: string;
}

function requireProxyCredential(request: CodexStructuredTurnRequest): CodexProxyCredential {
  const outletUrl = request.credential.baseUrl?.trim();
  const bearer = request.credential.bearer?.trim();
  if (!outletUrl || !bearer) {
    throw new Error(`${request.label} has no ChatGPT credential: the Host has no codex-oauth outlet address or bearer`);
  }
  return { outletUrl, bearer };
}

function codexArgs(
  request: CodexStructuredTurnRequest,
  proxy: CodexProxyCredential,
  work: string,
  imagePaths: string[],
): string[] {
  return [
    'exec',
    '--json',
    '--ephemeral',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--ignore-rules',
    '--sandbox',
    'read-only',
    '--color',
    'never',
    '--model',
    request.model,
    '-c',
    `model_reasoning_effort=${JSON.stringify(request.reasoningEffort)}`,
    '-c',
    'web_search="disabled"',
    '-c',
    'tools.experimental_request_user_input.enabled=false',
    '-c',
    `openai_base_url=${JSON.stringify(proxy.outletUrl)}`,
    ...CODEX_TURN_DISABLED_FEATURES.flatMap((feature) => ['--disable', feature]),
    '--cd',
    work,
    '--output-schema',
    join(work, 'schema.json'),
    '--output-last-message',
    join(work, 'answer.json'),
    ...imagePaths.flatMap((file) => ['--image', file]),
    '-',
  ];
}

function turnEnv(
  request: CodexStructuredTurnRequest,
  proxy: CodexProxyCredential,
  home: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SYSTEM_ENV_KEYS) {
    const value = request.env[key];
    if (typeof value === 'string') env[key] = value;
  }
  env.HOME = home;
  env.CODEX_HOME = home;
  env.CODEX_API_KEY = proxy.bearer;
  const egressProxy = request.egressProxy?.trim();
  if (egressProxy) {
    for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) env[key] = egressProxy;
    const outletHost = new URL(proxy.outletUrl).hostname.replace(/^\[|\]$/g, '');
    env.NO_PROXY = env.no_proxy = [...new Set(['localhost', '127.0.0.1', '::1', outletHost])].join(',');
  }
  return env;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function readEvents(stdout: string): { error?: string; toolItem?: string; usage?: CodexTurnUsage } {
  let error: string | undefined;
  let toolItem: string | undefined;
  let usage: CodexTurnUsage | undefined;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let event: {
      type?: string;
      message?: unknown;
      error?: { message?: unknown };
      item?: { type?: string };
      usage?: Record<string, unknown>;
    };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === 'turn.failed' && typeof event.error?.message === 'string') error = event.error.message;
    else if (event.type === 'error' && typeof event.message === 'string') error = event.message;
    else if (event.type === 'turn.completed' && event.usage && typeof event.usage === 'object') {
      usage = {
        inputTokens: count(event.usage.input_tokens),
        cachedInputTokens: count(event.usage.cached_input_tokens),
        outputTokens: count(event.usage.output_tokens),
        reasoningOutputTokens: count(event.usage.reasoning_output_tokens),
      };
    }
    const itemType = event.item?.type;
    if (itemType && TOOL_ITEM_TYPES.has(itemType)) toolItem = itemType;
  }
  return { error, toolItem, usage };
}

export async function runCodexStructuredTurn(request: CodexStructuredTurnRequest): Promise<unknown> {
  const { label } = request;
  const activity = request.activity ?? new TurnActivity();
  const scratch = mkdtempSync(join(tmpdir(), request.scratchPrefix));
  const home = join(scratch, 'home');
  const work = join(scratch, 'work');
  let child: ChildProcess | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const idle = watchTurnIdle(() => activity.lastActivityAt, request.idleTimeoutMs);
  let onAbort: (() => void) | undefined;
  try {
    if (request.signal?.aborted) throw new Error(`${label} was stopped`);
    const proxy = requireProxyCredential(request);
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(work, { mode: 0o700 });
    writeFileSync(join(work, 'schema.json'), JSON.stringify(request.schema));
    const imagePaths = request.images.map((png, index) => {
      const file = join(work, `image-${index + 1}.png`);
      writeFileSync(file, png);
      return file;
    });
    const launcher = request.launcher ?? defaultCodexLauncher();
    const spawned = (request.spawnImpl ?? spawnCodex)(
      process.execPath,
      [launcher, ...codexArgs(request, proxy, work, imagePaths)],
      {
        cwd: work,
        env: turnEnv(request, proxy, home),
      },
    );
    child = spawned;
    let stdout = '';
    let stderrTail = '';
    spawned.stdout?.on('data', (chunk: Buffer | string) => {
      activity.mark();
      stdout += String(chunk);
    });
    spawned.stderr?.on('data', (chunk: Buffer | string) => {
      stderrTail = (stderrTail + String(chunk)).slice(-600);
    });
    const exited = new Promise<{ code: number | null; error?: Error }>((resolve) => {
      spawned.once('error', (error) => resolve({ code: null, error }));
      spawned.once('close', (code) => resolve({ code }));
    });
    spawned.stdin?.on('error', () => undefined);
    spawned.stdin?.end(request.prompt);

    const outcome = await Promise.race([
      idle.stalled,
      exited.then((result) => ({ ...result, ended: null })),
      new Promise<{ ended: 'timeout' }>((resolve) => {
        timeout = setTimeout(() => resolve({ ended: 'timeout' }), request.timeoutMs);
      }),
      new Promise<{ ended: 'stopped' }>((resolve) => {
        onAbort = () => resolve({ ended: 'stopped' });
        request.signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
    if (outcome.ended) {
      killGroup(spawned);
      await exited;
      if (outcome.ended === 'stalled')
        throw new Error(`${label} stalled (no output for ${request.idleTimeoutMs! / 1000}s)`);
      throw new Error(outcome.ended === 'timeout' ? `${label} timed out` : `${label} was stopped`);
    }
    if (outcome.error) throw new Error(`${label} could not start Codex: ${outcome.error.message}`);
    const events = readEvents(stdout);
    if (events.usage) request.onUsage?.(events.usage);
    if (events.toolItem) throw new Error(`${label} ran a tool (${events.toolItem}); the answer is discarded`);
    if (outcome.code !== 0) {
      const detail = events.error ?? stderrTail.trim();
      throw new Error(`${label} failed (exit ${outcome.code})${detail ? `: ${detail.slice(-300)}` : ''}`);
    }
    let text: string;
    try {
      text = readFileSync(join(work, 'answer.json'), 'utf8');
    } catch {
      throw new Error(`${label} returned no structured output`);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error(`${label} returned an answer that is not JSON`);
    }
  } finally {
    idle.stop();
    if (timeout) clearTimeout(timeout);
    if (onAbort) request.signal?.removeEventListener('abort', onAbort);
    if (child && child.exitCode === null && child.signalCode === null) killGroup(child);
    rmSync(scratch, { recursive: true, force: true });
  }
}

function killGroup(child: ChildProcess): void {
  try {
    if (child.pid) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}
