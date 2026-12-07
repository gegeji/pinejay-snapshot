import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { newId } from '@shared/ids.js';
import { maybeSaveLargeToolOutput } from './large-output-store.js';
import { registerModuleTools } from './server.js';
import { z } from 'zod';

import { defineTool, err, ok } from './types.js';

function log(msg: string): void {
  console.error(`[mcp-tools] ${msg}`);
}

const DEFAULT_TIMEOUT_SEC = 60;
const MAX_TIMEOUT_SEC = 300;

const MAX_CAPTURE_BYTES = 10 * 1024 * 1024;

const MAX_STAGING_DIRS = 50;

const ENV_WHITELIST = ['PATH', 'HOME', 'LANG', 'TMPDIR'] as const;

const LANGUAGE = z.enum(['python', 'node', 'bash']);
type Language = z.infer<typeof LANGUAGE>;

interface LanguageSpec {
  scriptFile: string;
  interpreters: string[];
}

const LANGUAGES: Record<Language, LanguageSpec> = {
  python: { scriptFile: 'main.py', interpreters: ['python3', 'python'] },
  node: { scriptFile: 'main.js', interpreters: ['node', 'bun'] },
  bash: { scriptFile: 'main.sh', interpreters: ['bash', 'sh'] },
};

export function binaryExists(name: string): boolean {
  if (name.includes('/')) {
    try {
      fs.accessSync(name, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const dir of dirs) {
    if (!dir) continue;
    try {
      fs.accessSync(path.join(dir, name), fs.constants.X_OK);
      return true;
    } catch {}
  }
  return false;
}

function resolveInterpreter(language: Language): string | null {
  for (const candidate of LANGUAGES[language].interpreters) {
    if (binaryExists(candidate)) return candidate;
  }
  return null;
}

function stagingRoot(): string {
  return process.env.NANOCLAW_EXECUTE_CODE_DIR || '/workspace/agent/.execute-code';
}

export function scrubbedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ENV_WHITELIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function pruneOldStagingDirs(root: string, keep: number): void {
  try {
    const entries = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const full = path.join(root, entry.name);
        return { full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    const excess = entries.length - keep;
    for (let i = 0; i < excess; i++) fs.rmSync(entries[i].full, { recursive: true, force: true });
  } catch (e) {
    log(`pruneOldStagingDirs failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
  }
}

function listArtifacts(dir: string, exclude: Set<string>): Array<{ path: string; bytes: number }> {
  const out: Array<{ path: string; bytes: number }> = [];
  const walk = (cur: string): void => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        if (exclude.has(path.relative(dir, full))) continue;
        try {
          out.push({ path: full, bytes: fs.statSync(full).size });
        } catch {}
      }
    }
  };
  try {
    walk(dir);
  } catch {}
  return out;
}

function capString(raw: Buffer | string | undefined, maxBytes: number): string {
  const text = raw === undefined ? '' : typeof raw === 'string' ? raw : raw.toString('utf8');
  if (text.length <= maxBytes) return text;
  return text.slice(0, maxBytes) + `\n[execute_code: output truncated at ${maxBytes} bytes]`;
}

const executeCodeInput = z.object({
  language: LANGUAGE.describe('Interpreter to run the code with.'),
  code: z.string().describe('Source code to execute.'),
  timeoutSec: z
    .number()
    .optional()
    .describe(`Kill the process after this many seconds. Default ${DEFAULT_TIMEOUT_SEC}, max ${MAX_TIMEOUT_SEC}.`),
  stdin: z.string().optional().describe('Optional text piped to the process stdin.'),
  args: z.array(z.string()).optional().describe('Optional argv passed to the script after the script path.'),
});

export type ExecuteCodeArgs = z.infer<typeof executeCodeInput>;

export interface ExecuteCodeResult {
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  language: Language;
  interpreter: string;
  stdout: string;
  stderr: string;
  artifacts: Array<{ path: string; bytes: number }>;
}

export interface RunExecuteCodeDeps {
  spawnSync?: typeof spawnSync;
}

export async function runExecuteCode(args: ExecuteCodeArgs, deps: RunExecuteCodeDeps = {}): Promise<ExecuteCodeResult> {
  const spawnSyncImpl = deps.spawnSync ?? spawnSync;
  const spec = LANGUAGES[args.language];
  const interpreter = resolveInterpreter(args.language);
  if (interpreter === null) {
    throw new Error(
      `language "${args.language}" is not available in this container image (looked for: ${spec.interpreters.join(', ')}).`,
    );
  }

  const timeoutSec = Math.min(
    MAX_TIMEOUT_SEC,
    Math.max(1, args.timeoutSec ? Math.floor(args.timeoutSec) : DEFAULT_TIMEOUT_SEC),
  );

  const root = stagingRoot();
  fs.mkdirSync(root, { recursive: true });
  pruneOldStagingDirs(root, MAX_STAGING_DIRS);
  const dir = path.join(root, newId('exec'));
  fs.mkdirSync(dir, { recursive: true });

  const scriptPath = path.join(dir, spec.scriptFile);
  fs.writeFileSync(scriptPath, args.code, 'utf8');

  const extraArgs = args.args ?? [];
  const start = Date.now();
  const run = spawnSyncImpl(interpreter, [spec.scriptFile, ...extraArgs], {
    cwd: dir,
    env: scrubbedEnv(),
    input: args.stdin,
    timeout: timeoutSec * 1000,
    killSignal: 'SIGKILL',
    maxBuffer: MAX_CAPTURE_BYTES,
  });
  const durationMs = Date.now() - start;

  const errorCode = (run.error as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = errorCode === 'ETIMEDOUT';
  let stderr = capString(run.stderr, MAX_CAPTURE_BYTES);
  if (run.error && !timedOut) {
    stderr += `${stderr ? '\n' : ''}[execute_code error] ${run.error.message}`;
  }

  const artifacts = listArtifacts(dir, new Set([spec.scriptFile]));

  return {
    exitCode: run.status,
    durationMs,
    timedOut,
    language: args.language,
    interpreter,
    stdout: maybeSaveLargeToolOutput({ toolName: 'execute_code', content: capString(run.stdout, MAX_CAPTURE_BYTES) }),
    stderr: maybeSaveLargeToolOutput({ toolName: 'execute_code', content: stderr }),
    artifacts,
  };
}

export const executeCode = defineTool({
  name: 'execute_code',
  description:
    'Run a short python/node/bash script with a SCRUBBED environment (only PATH/HOME/LANG/TMPDIR — no API keys, ' +
    'bearers, or host URLs) in a per-call staging directory, returning structured {exitCode, durationMs, stdout, ' +
    'stderr, artifacts}. Prefer this over Bash whenever you run untrusted/third-party code, or any code that could ' +
    "print environment variables — Bash inherits the container's full env (including credential-proxy keys); " +
    'execute_code does not. The container itself is still the isolation boundary; this is not a second sandbox.',
  input: executeCodeInput,
  async handler(input) {
    if (!input.code.trim()) {
      return err('code is required');
    }

    try {
      const result = await runExecuteCode(input);
      return ok(JSON.stringify(result, null, 2));
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e));
    }
  },
});

registerModuleTools('execute-code', null, [executeCode]);
