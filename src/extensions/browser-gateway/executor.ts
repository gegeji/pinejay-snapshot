import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isLegitimateFileMissing } from '../../shared/util/legitimate-missing.js';
import { assertPublicHost, SafeFetchError } from '../../shared/util/safe-fetch.js';
import { healBrowserBridge as defaultHealBrowserBridge } from './bridge.js';
import { browserGatewaySettings } from './host-context.js';
import { classifyExecutorError } from './error-classification.js';
import type {
  BrowserGatewayExecutorFailure,
  BrowserGatewayExecutorInput,
  BrowserGatewayExecutorResult,
  BrowserGatewayPolicy,
} from './types.js';

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BUFFER = 1 * 1024 * 1024;

async function guardTargetUrl(url: string, started: number): Promise<BrowserGatewayExecutorFailure | null> {
  return url ? rejectNonPublicUrl(url, started) : null;
}

async function rejectNonPublicUrl(url: string, started: number): Promise<BrowserGatewayExecutorFailure | null> {
  try {
    await assertPublicHost(url);
    return null;
  } catch (err) {
    const reason = err instanceof SafeFetchError ? err.reason : 'invalid_url';
    return {
      ok: false,
      source: 'opencli',
      error: {
        code: 'COMMAND_NOT_ALLOWED',
        message: `Target URL rejected (${reason}): browser-gateway does not navigate to private, loopback, link-local, or cloud-metadata addresses.`,
        retryable: false,
      },
      stderr: '',
      durationMs: Date.now() - started,
    };
  }
}

async function guardLandedUrl(binary: string, started: number): Promise<BrowserGatewayExecutorFailure | null> {
  let landedUrl: string;
  try {
    const { stdout } = await runCli(binary, ['browser', 'get', 'url'], false);
    landedUrl = stdout.trim();
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr ?? '';
    return {
      ok: false,
      source: 'opencli',
      error: classifyExecutorError(err, stderr),
      stderr,
      durationMs: Date.now() - started,
    };
  }
  if (!landedUrl) {
    return {
      ok: false,
      source: 'opencli',
      error: {
        code: 'COMMAND_NOT_ALLOWED',
        message:
          'Landed URL could not be verified after navigation: browser-gateway blocks reads when the post-navigation location is unknown or blank.',
        retryable: false,
      },
      stderr: '',
      durationMs: Date.now() - started,
    };
  }
  return rejectNonPublicUrl(landedUrl, started);
}

export interface BrowserGatewayExecutorDeps {
  healBridge?: () => Promise<boolean>;
}

export async function executeBrowserGatewayCommand(
  input: BrowserGatewayExecutorInput,
  deps: BrowserGatewayExecutorDeps = {},
): Promise<BrowserGatewayExecutorResult> {
  let result = await runAttempt(input);
  if (!result.ok && result.error.code === 'BROWSER_BRIDGE_UNAVAILABLE') {
    const heal = deps.healBridge ?? defaultHealBrowserBridge;
    if (await heal()) result = await runAttempt(input);
  }
  return result;
}

async function runAttempt(input: BrowserGatewayExecutorInput): Promise<BrowserGatewayExecutorResult> {
  let lastErr: unknown = null;
  let lastStderr = '';
  let lastSource: 'opencli' | 'autocli' | null = null;
  const started = Date.now();

  if (input.policy.riskLevel === 'browser_read') {
    const url = typeof input.args.url === 'string' ? input.args.url : '';
    const binary = resolveBinary('opencli');
    const fail = (err: unknown): BrowserGatewayExecutorResult => {
      lastErr = err;
      lastStderr = (err as { stderr?: string }).stderr ?? '';
      return {
        ok: false,
        source: 'opencli',
        error: classifyExecutorError(lastErr, lastStderr),
        stderr: lastStderr,
        durationMs: Date.now() - started,
      };
    };
    const blocked = await guardTargetUrl(url, started);
    if (blocked) return blocked;
    try {
      await runCli(binary, ['browser', 'open', url], false);
    } catch (err) {
      return fail(err);
    }
    const landedBlocked = await guardLandedUrl(binary, started);
    if (landedBlocked) return landedBlocked;
    try {
      const argv = buildL2Argv(input.policy.command, input.args);
      const { stdout, stderr } = await runCli(binary, argv, input.foreground);
      return {
        ok: true,
        source: 'opencli',
        stdout,
        stderr,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      return fail(err);
    }
  }

  if (input.policy.site === 'web' && input.policy.command === 'read') {
    const url = typeof input.args.url === 'string' ? input.args.url : '';
    const blocked = await guardTargetUrl(url, started);
    if (blocked) return blocked;
    const binary = resolveBinary('opencli');
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-webread-'));
    try {
      const argv = ['web', 'read'];
      if (url) argv.push('--url', url);
      argv.push('--output', outDir, '--format', 'json');
      const { stdout, stderr } = await runCli(binary, argv, input.foreground);
      const landedBlocked = await guardLandedUrl(binary, started);
      if (landedBlocked) return landedBlocked;
      const body = readFirstMarkdown(outDir);
      return {
        ok: true,
        source: 'opencli',
        stdout: body ?? stdout,
        stderr,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr ?? '';
      return {
        ok: false,
        source: 'opencli',
        error: classifyExecutorError(err, stderr),
        stderr,
        durationMs: Date.now() - started,
      };
    } finally {
      try {
        fs.rmSync(outDir, { recursive: true, force: true });
      } catch {}
    }
  }

  for (const tool of input.policy.toolFallbacks) {
    const binary = resolveBinary(tool);
    const argv = buildArgv(tool, input.policy, input.args);
    try {
      const { stdout, stderr } = await runCli(binary, argv, input.foreground);
      return {
        ok: true,
        source: tool,
        stdout,
        stderr,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      lastErr = err;
      lastStderr = (err as { stderr?: string }).stderr ?? '';
      lastSource = tool;
      if (!isLegitimateFileMissing(err)) break;
    }
  }

  return {
    ok: false,
    source: lastSource,
    error: classifyExecutorError(lastErr, lastStderr),
    stderr: lastStderr,
    durationMs: Date.now() - started,
  };
}

function buildL2Argv(command: string, args: Record<string, unknown>): string[] {
  switch (command) {
    case 'state':
      return ['browser', 'state'];
    case 'get-title':
      return ['browser', 'get', 'title'];
    case 'get-url':
      return ['browser', 'get', 'url'];
    case 'get-html': {
      const selector = typeof args.selector === 'string' && args.selector.length > 0 ? args.selector : null;
      return selector ? ['browser', 'get', 'html', '--selector', selector] : ['browser', 'get', 'html'];
    }
    case 'network':
      return ['browser', 'network'];
    default:
      return ['browser', command];
  }
}

function resolveBinary(tool: 'opencli' | 'autocli'): string {
  const settings = browserGatewaySettings.get();
  const opencli = settings.get('OPENCLI_BIN', { source: 'process' });
  if (tool === 'opencli' && opencli) return opencli;
  const autocli = settings.get('AUTOCLI_BIN', { source: 'process' });
  if (tool === 'autocli' && autocli) return autocli;
  return tool;
}

function buildArgv(
  _tool: 'opencli' | 'autocli',
  policy: BrowserGatewayPolicy,
  args: Record<string, unknown>,
): string[] {
  // `opencli web read` is the one allowlisted command that takes its target as
  // a NAMED `--url` option and rejects `--limit` — unlike the adapter sites
  // (arxiv/pubmed/...) which take a positional query + `--limit`. The generic
  // builder below shipped `web read <url> --limit N` and opencli 1.7.x answered
  // `error: required option '--url <value>' not specified`, so read_site(web,
  // read) never worked. Special-case it to the correct surface. (Body text is
  // written to opencli's --output dir; for inline page text the agent should
  // use extract_browser_content / read_browser_state, which return stdout.)
  if (policy.site === 'web' && policy.command === 'read') {
    const url = firstString(args.url);
    const argv = ['web', 'read'];
    if (url) argv.push('--url', url);
    argv.push('--format', 'json');
    return argv;
  }
  const argv = [policy.site, policy.command];
  const positional =
    firstString(args.query) ?? firstString(args.url) ?? firstString(args.id) ?? firstString(args.input);
  if (positional) argv.push(positional);
  const limit = readLimit(args.limit, policy);
  argv.push('--limit', String(limit));
  argv.push('--format', 'json');
  return argv;
}

function firstString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readFirstMarkdown(dir: string): string | null {
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith('.md')) return fs.readFileSync(full, 'utf8');
    }
  }
  return null;
}

function readLimit(value: unknown, policy: BrowserGatewayPolicy): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return Math.min(policy.defaultItems, policy.maxItems);
  return Math.min(n, policy.maxItems);
}

function runCli(binary: string, argv: string[], foreground: boolean): Promise<{ stdout: string; stderr: string }> {
  const finalArgv = foreground ? [...argv, '--focus'] : argv;
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      finalArgv,
      {
        shell: false,
        timeout: DEFAULT_TIMEOUT_MS,
        maxBuffer: DEFAULT_MAX_BUFFER,
        env: {
          ...browserGatewaySettings.get().processEnv(),
          OPENCLI_WINDOW_FOCUSED: foreground ? '1' : '0',
          OPENCLI_LIVE: '0',
        },
      },
      (error, stdout, stderr) => {
        if (error) {
          (error as { stderr?: string }).stderr = stderr;
          reject(error);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}
