/**
 * Codex PreToolUse hook: applies the shared tool guards (tool-guards.ts) to
 * Codex's shell and `apply_patch` calls before they run.
 *
 * Codex runs unattended with `approvalPolicy: 'never'`, so it never asks
 * anything; a PreToolUse hook is the one place a call can still be refused.
 * Codex starts the hook as a separate process, writes the call as JSON on
 * stdin, and reads a deny decision from stdout. The payload names the shell
 * tool `Bash` with the script in `tool_input.command`, and `apply_patch`
 * carries the patch text in the same field, so the Claude-shaped guard input
 * applies unchanged.
 *
 * Codex treats a hook that crashes or exits with an unexpected status as "no
 * opinion" and runs the tool anyway. Every failure path here therefore exits
 * with status 2, which Codex enforces as a block, so a bug in the hook cannot
 * silently turn the guard off.
 */
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

import {
  containerSensitiveExtras,
  guardToolCall,
  mergeSensitiveExtras,
  type SensitivePathExtras,
} from './tool-guards.js';

export const CODEX_GUARDED_TOOLS = ['Bash', 'apply_patch'] as const;

export function codexSensitiveExtras(env: NodeJS.ProcessEnv = process.env): SensitivePathExtras {
  const home = env.HOME || '/home/node';
  const codexHome = env.CODEX_HOME || path.join(home, '.codex');
  return mergeSensitiveExtras(containerSensitiveExtras(env), {
    dirSegments: ['.codex-auth'],
    files: ['auth.json', 'config.toml', 'hooks.json'].map((name) => path.join(codexHome, name)),
    variables: { CODEX_HOME: codexHome },
  });
}

export type CodexHookVerdict = { allow: true } | { allow: false; reason: string };

export function decideCodexPreToolUse(rawInput: string, env: NodeJS.ProcessEnv = process.env): CodexHookVerdict {
  let payload: unknown;
  try {
    payload = JSON.parse(rawInput);
  } catch {
    return { allow: false, reason: 'Blocked: the tool-call guard could not read the hook input.' };
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { allow: false, reason: 'Blocked: the tool-call guard could not read the hook input.' };
  }
  const input = payload as { tool_name?: unknown; tool_input?: unknown; cwd?: unknown };
  const toolName = typeof input.tool_name === 'string' ? input.tool_name : '';
  const toolInput =
    typeof input.tool_input === 'object' && input.tool_input !== null
      ? (input.tool_input as Record<string, unknown>)
      : undefined;
  const cwd = typeof input.cwd === 'string' && input.cwd !== '' ? input.cwd : '/workspace/agent';
  const verdict = guardToolCall(toolName, toolInput, cwd, codexSensitiveExtras(env));
  return verdict ? { allow: false, reason: verdict.stopReason } : { allow: true };
}

export function codexDenyOutput(reason: string): string {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  });
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function codexGuardHookCommand(): string {
  return `${shellQuote(process.execPath)} ${shellQuote(fileURLToPath(import.meta.url))}`;
}

export function selfTestCodexGuardHook(command: string, env: NodeJS.ProcessEnv = process.env): void {
  const probe = JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'cat ./.env' },
    cwd: '/workspace/agent',
  });
  const result = spawnSync('sh', ['-c', command], { input: probe, env, encoding: 'utf8', timeout: 15_000 });
  let denied = false;
  try {
    const out = JSON.parse(result.stdout) as { hookSpecificOutput?: { permissionDecision?: string } };
    denied = out.hookSpecificOutput?.permissionDecision === 'deny';
  } catch {
    denied = false;
  }
  if (result.status !== 0 || !denied) {
    throw new Error(
      `Codex guard hook self-test failed (status=${result.status}): ${String(result.stderr || result.error || '').slice(0, 300)}`,
    );
  }
}

function main(): void {
  try {
    const verdict = decideCodexPreToolUse(fs.readFileSync(0, 'utf8'));
    if (!verdict.allow) process.stdout.write(codexDenyOutput(verdict.reason));
  } catch (err) {
    process.stderr.write(`Blocked: the tool-call guard failed (${err instanceof Error ? err.message : String(err)}).`);
    process.exit(2);
  }
}

if (import.meta.main) main();
