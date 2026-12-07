import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { MessageInRow } from '../../core/db/messages-in.js';
import { touchHeartbeat } from '../../core/db/connection.js';

const SCRIPT_TIMEOUT_MS = 30_000;
const SCRIPT_MAX_BUFFER = 1024 * 1024;

export interface ScriptResult {
  wakeAgent: boolean;
  data?: unknown;
}

function log(msg: string): void {
  console.error(`[task-script] ${msg}`);
}

export async function runScript(script: string, taskId: string, signal?: AbortSignal): Promise<ScriptResult | null> {
  if (signal?.aborted) return null;
  const scriptPath = path.join('/tmp', `task-script-${taskId}.sh`);
  try {
    fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  } catch (err) {
    log(`[${taskId}] failed to stage script: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }

  return new Promise((resolve) => {
    let stopped = false;
    let failure = '';
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const child = spawn('bash', [scriptPath], { detached: true, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const killGroup = (killSignal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, killSignal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(killSignal);
      }
    };
    const stop = (reason: string) => {
      if (stopped) return;
      stopped = true;
      failure = reason;
      killGroup('SIGTERM');
      escalation = setTimeout(() => killGroup('SIGKILL'), 1000);
    };
    const onAbort = () => stop('script cancelled');
    const timeout = setTimeout(() => stop('script timeout'), SCRIPT_TIMEOUT_MS);
    const collect = (chunk: string, isError: boolean) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > SCRIPT_MAX_BUFFER) {
        stop('script output exceeded maxBuffer');
        return;
      }
      if (isError) stderr += chunk;
      else stdout += chunk;
    };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => collect(chunk, false));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => collect(chunk, true));
    child.on('error', (error) => {
      failure = error.message;
    });
    child.on('close', (code, exitSignal) => {
      clearTimeout(timeout);
      if (escalation) clearTimeout(escalation);
      signal?.removeEventListener('abort', onAbort);
      if (stopped || failure || code !== 0) killGroup('SIGKILL');
      try {
        fs.unlinkSync(scriptPath);
      } catch {}

      if (stderr) {
        log(`[${taskId}] stderr: ${stderr.slice(0, 500)}`);
      }

      if (failure || stopped || code !== 0) {
        log(`[${taskId}] error: ${failure || `script exited ${code ?? exitSignal}`}`);
        return resolve(null);
      }

      const lines = stdout.trim().split('\n');
      const lastLine = lines[lines.length - 1];
      if (!lastLine) {
        log(`[${taskId}] no output`);
        return resolve(null);
      }

      try {
        const result = JSON.parse(lastLine);
        if (typeof result.wakeAgent !== 'boolean') {
          log(`[${taskId}] output missing wakeAgent boolean: ${lastLine.slice(0, 200)}`);
          return resolve(null);
        }
        resolve(result as ScriptResult);
      } catch {
        log(`[${taskId}] output is not valid JSON: ${lastLine.slice(0, 200)}`);
        resolve(null);
      }
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

export interface TaskScriptOutcome {
  keep: MessageInRow[];
  skipped: string[];
}

export async function applyPreTaskScripts(
  messages: MessageInRow[],
  execute: typeof runScript = runScript,
): Promise<TaskScriptOutcome> {
  const keep: MessageInRow[] = [];
  const skipped: string[] = [];

  for (const msg of messages) {
    if (msg.kind !== 'task') {
      keep.push(msg);
      continue;
    }

    let content: Record<string, unknown>;
    try {
      content = JSON.parse(msg.content);
    } catch {
      keep.push(msg);
      continue;
    }

    const script = typeof content.script === 'string' ? (content.script as string) : null;
    if (!script) {
      keep.push(msg);
      continue;
    }

    log(`running script for task ${msg.id}`);
    touchHeartbeat();
    const result = await execute(script, msg.id);
    touchHeartbeat();

    if (!result || !result.wakeAgent) {
      const reason = result ? 'wakeAgent=false' : 'script error/no output';
      log(`task ${msg.id} skipped: ${reason}`);
      skipped.push(msg.id);
      continue;
    }

    log(`task ${msg.id} wakeAgent=true, enriching prompt`);
    content.scriptOutput = result.data ?? null;
    keep.push({ ...msg, content: JSON.stringify(content) });
  }

  return { keep, skipped };
}
