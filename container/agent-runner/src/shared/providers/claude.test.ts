import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  classifyRateLimitEvent,
  classifyDestructiveBashCommand,
  classifySdkError,
  claudeToolGuard,
  detectSensitiveFileAccess,
  matchesSensitivePathPattern,
  translateClaudeSdkMessage,
  translateClaudeSdkStreamWithInactivityTimeout,
} from './claude.js';
import type { ProviderEvent } from './types.js';

function findError(events: ProviderEvent[]): Extract<ProviderEvent, { type: 'error' }> | undefined {
  return events.find((e): e is Extract<ProviderEvent, { type: 'error' }> => e.type === 'error');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function* delayedMessages(items: Array<{ delayMs: number; message: unknown }>): AsyncGenerator<unknown> {
  for (const item of items) {
    await sleep(item.delayMs);
    yield item.message;
  }
}

async function collect(events: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

describe('classifySdkError', () => {
  it('401 → auth', () => {
    expect(classifySdkError({ status: 401 })).toBe('auth');
  });
  it('403 → auth', () => {
    expect(classifySdkError({ status: 403 })).toBe('auth');
  });
  it('429 → rate-limit', () => {
    expect(classifySdkError({ status: 429 })).toBe('rate-limit');
  });
  it('402 → quota', () => {
    expect(classifySdkError({ status: 402 })).toBe('quota');
  });
  it('500 → network', () => {
    expect(classifySdkError({ status: 500 })).toBe('network');
  });
  it('context overflow message → context-overflow', () => {
    expect(classifySdkError({ message: 'context window exceeded' })).toBe('context-overflow');
    expect(classifySdkError({ message: 'prompt is too long' })).toBe('context-overflow');
  });
  it('quota wording without status → quota', () => {
    expect(classifySdkError({ message: 'You have exceeded your quota' })).toBe('quota');
  });
  it('auth wording without 401 → auth (gateway 500 case)', () => {
    expect(classifySdkError({ status: 500, message: 'invalid api key' })).toBe('auth');
  });
  it('ECONNRESET → network', () => {
    expect(classifySdkError({ code: 'ECONNRESET' })).toBe('network');
  });
  it('content-policy block → client-error', () => {
    expect(classifySdkError({ status: 400, message: 'Output blocked by content management policy' })).toBe(
      'client-error',
    );
    expect(classifySdkError({ message: 'flagged for possible cybersecurity risk' })).toBe('client-error');
    expect(classifySdkError({ message: 'This request violates our usage policies' })).toBe('client-error');
  });
  it('extended-thinking 400 → client-error', () => {
    expect(
      classifySdkError({
        status: 400,
        message: 'thinking or redacted_thinking blocks in the latest assistant message cannot be modified',
      }),
    ).toBe('client-error');
    expect(classifySdkError({ status: 400, message: 'thinking blocks have an invalid signature' })).toBe(
      'client-error',
    );
  });
  it('unsupported parameter 400 → client-error', () => {
    expect(classifySdkError({ status: 400, message: "Unsupported parameter: 'max_tokens' is not supported" })).toBe(
      'client-error',
    );
    expect(classifySdkError({ code: 'unknown_parameter', message: 'unknown parameter' })).toBe('client-error');
  });
  it('5xx with a client-error-shaped body still classifies as network (severity wins)', () => {
    expect(classifySdkError({ status: 503, message: 'unsupported parameter somewhere upstream' })).toBe('network');
  });
  it('empty/missing → unknown', () => {
    expect(classifySdkError(undefined)).toBe('unknown');
    expect(classifySdkError({})).toBe('unknown');
  });
});

describe('translateClaudeSdkMessage error subtypes', () => {
  it('system/error with 401 yields agent error classified auth', () => {
    const events = translateClaudeSdkMessage({
      type: 'system',
      subtype: 'error',
      error: { status: 401, message: 'unauthorized', request_id: 'req-1' },
      model: 'claude-sonnet-4-5',
    });
    const err = findError(events);
    expect(err).toBeDefined();
    expect(err!.classification).toBe('auth');
    expect(err!.requestId).toBe('req-1');
    expect(err!.model).toBe('claude-sonnet-4-5');
  });

  it('matches rejected rate_limit_event as a top-level SDK message', () => {
    const events = translateClaudeSdkMessage({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' },
    });
    expect(findError(events)?.classification).toBe('rate-limit');
  });

  it('does not turn allowed rate-limit telemetry into an error', () => {
    const events = translateClaudeSdkMessage({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed', utilization: 0.25 },
    });
    expect(findError(events)).toBeUndefined();
  });

  it('api_retry classifies as network and marks retryInFlight (self-heal visibility)', () => {
    const events = translateClaudeSdkMessage({ type: 'system', subtype: 'api_retry' });
    const err = findError(events);
    expect(err?.classification).toBe('network');
    expect(err?.retryInFlight).toBe(true);
  });

  it('generic 5xx error → network', () => {
    const events = translateClaudeSdkMessage({
      type: 'system',
      subtype: 'error',
      error: { status: 503 },
    });
    expect(findError(events)?.classification).toBe('network');
  });

  it('context-overflow message → context-overflow', () => {
    const events = translateClaudeSdkMessage({
      type: 'system',
      subtype: 'error',
      error: { message: 'maximum context length exceeded' },
    });
    expect(findError(events)?.classification).toBe('context-overflow');
  });

  it('empty error payload → unknown', () => {
    const events = translateClaudeSdkMessage({ type: 'system', subtype: 'error' });
    expect(findError(events)?.classification).toBe('unknown');
  });

  it('init / result continue to flow through unchanged', () => {
    const initEvents = translateClaudeSdkMessage({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    expect(initEvents.find((e) => e.type === 'init')).toBeDefined();

    const resultEvents = translateClaudeSdkMessage({ type: 'result', result: 'hello' });
    const res = resultEvents.find((e): e is Extract<ProviderEvent, { type: 'result' }> => e.type === 'result');
    expect(res?.text).toBe('hello');
  });
});

describe('classifyRateLimitEvent', () => {
  it('ignores allowed and warning telemetry', () => {
    expect(classifyRateLimitEvent({ status: 'allowed' })).toBeNull();
    expect(classifyRateLimitEvent({ status: 'allowed_warning', utilization: 0.9 })).toBeNull();
  });

  it('classifies a rejected time window as rate-limit and normalizes epoch seconds', () => {
    expect(
      classifyRateLimitEvent({
        status: 'rejected',
        rateLimitType: 'five_hour',
        resetsAt: 1_800_000_000,
      }),
    ).toEqual({
      message: 'Rate limit [five_hour] (resets 2027-01-15T08:00:00.000Z)',
      classification: 'rate-limit',
    });
  });

  it('classifies both SDK credit signals as quota exhaustion', () => {
    expect(classifyRateLimitEvent({ status: 'rejected', errorCode: 'credits_required' })).toEqual({
      message: 'Out of credits',
      classification: 'quota',
    });
    expect(
      classifyRateLimitEvent({ status: 'rejected', overageDisabledReason: 'out_of_credits' })?.classification,
    ).toBe('quota');
  });
});

describe('translateClaudeSdkMessage isError / errors[] fallback', () => {
  function findResult(events: ProviderEvent[]): Extract<ProviderEvent, { type: 'result' }> | undefined {
    return events.find((e): e is Extract<ProviderEvent, { type: 'result' }> => e.type === 'result');
  }

  it('error_max_budget_usd result (no `result` field) surfaces isError + errors[] text', () => {
    const events = translateClaudeSdkMessage({
      type: 'result',
      subtype: 'error_max_budget_usd',
      is_error: true,
      errors: ['Monthly spending limit of $500 reached. Add your own key at https://example.com/keys'],
    });
    const res = findResult(events);
    expect(res?.isError).toBe(true);
    expect(res?.text).toBe('Monthly spending limit of $500 reached. Add your own key at https://example.com/keys');
  });

  it('joins multiple errors[] entries with a newline', () => {
    const events = translateClaudeSdkMessage({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['403 billing_error', 'Your organization has been suspended for non-payment.'],
    });
    const res = findResult(events);
    expect(res?.text).toBe('403 billing_error\nYour organization has been suspended for non-payment.');
    expect(res?.isError).toBe(true);
  });

  it('error subtype with an empty errors[] array still has no text (falls back to the empty-result path)', () => {
    const events = translateClaudeSdkMessage({
      type: 'result',
      subtype: 'error_max_turns',
      is_error: true,
      errors: [],
    });
    const res = findResult(events);
    expect(res?.text).toBeNull();
  });

  it('a normal success result never sets isError, even if the SDK sent is_error:true alongside real result text', () => {
    const events = translateClaudeSdkMessage({
      type: 'result',
      subtype: 'success',
      is_error: true,
      result: 'a genuine reply',
    });
    const res = findResult(events);
    expect(res?.text).toBe('a genuine reply');
    expect(res?.isError).toBe(false);
  });

  it('a normal success result with is_error absent/false is unaffected', () => {
    const events = translateClaudeSdkMessage({ type: 'result', subtype: 'success', result: 'hi' });
    const res = findResult(events);
    expect(res?.text).toBe('hi');
    expect(res?.isError).toBe(false);
  });
});

describe('translateClaudeSdkStreamWithInactivityTimeout', () => {
  it('times out when the Claude SDK stream is silent past the inactivity window', async () => {
    const stream = translateClaudeSdkStreamWithInactivityTimeout(
      delayedMessages([{ delayMs: 40, message: { type: 'result', result: 'late' } }]),
      { timeoutMs: 10 },
    );

    let thrown: unknown;
    try {
      await collect(stream);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/没有新的模型\/工具活动|重试/);
    expect((thrown as { classification?: string }).classification).toBe('network');
  });

  it('refreshes the inactivity window on every Claude SDK message', async () => {
    const stream = translateClaudeSdkStreamWithInactivityTimeout(
      delayedMessages([
        { delayMs: 20, message: { type: 'system', subtype: 'init', session_id: 'sess-1' } },
        { delayMs: 20, message: { type: 'system', subtype: 'task_notification', summary: 'still working' } },
        { delayMs: 20, message: { type: 'result', result: 'done' } },
      ]),
      { timeoutMs: 35 },
    );

    const events = await collect(stream);
    expect(events.some((e) => e.type === 'init')).toBe(true);
    expect(events.filter((e) => e.type === 'activity')).toHaveLength(3);
    expect(events.find((e): e is Extract<ProviderEvent, { type: 'result' }> => e.type === 'result')?.text).toBe('done');
  });
});

describe('matchesSensitivePathPattern', () => {
  it('blocks dotenv family basenames', () => {
    expect(matchesSensitivePathPattern('.env')).toBe('.env*');
    expect(matchesSensitivePathPattern('/workspace/agent/.env.local')).toBe('.env*');
    expect(matchesSensitivePathPattern('/workspace/agent/.env.production')).toBe('.env*');
  });

  it('blocks credential basenames including any legacy Claude OAuth store', () => {
    expect(matchesSensitivePathPattern('credentials.json')).toBe('credentials*');
    expect(matchesSensitivePathPattern('/home/node/.claude/.credentials.json')).toBe('credentials*');
  });

  it('blocks anything inside a sensitive directory, not just the top-level entry', () => {
    expect(matchesSensitivePathPattern('/home/node/.ssh/config')).toBe('.ssh');
    expect(matchesSensitivePathPattern('/workspace/extra/repo/.aws/credentials')).toBe('.aws');
  });

  it('blocks private-key basenames but not their .pub twins', () => {
    expect(matchesSensitivePathPattern('/workspace/agent/id_rsa')).toBe('id_rsa');
    expect(matchesSensitivePathPattern('/workspace/agent/id_rsa.pub')).toBeNull();
  });

  it('blocks sensitive extensions', () => {
    expect(matchesSensitivePathPattern('/workspace/agent/server.pem')).toBe('.pem');
    expect(matchesSensitivePathPattern('/workspace/agent/vault.kdbx')).toBe('.kdbx');
  });

  it('does not false-positive on filenames that merely mention a blocked word', () => {
    expect(matchesSensitivePathPattern('/workspace/agent/credentials-notes.md')).toBeNull();
    expect(matchesSensitivePathPattern('/workspace/agent/envelope-budget.txt')).toBeNull();
    expect(matchesSensitivePathPattern('/workspace/agent/package.json')).toBeNull();
  });
});

describe('detectSensitiveFileAccess', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-sensitive-path-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('blocks Read of a relative .env path even before the file exists', () => {
    const reason = detectSensitiveFileAccess('Read', { file_path: '.env' }, tmpDir);
    expect(reason).toContain('.env*');
  });

  it('allows Read of an ordinary file', () => {
    expect(detectSensitiveFileAccess('Read', { file_path: 'README.md' }, tmpDir)).toBeNull();
  });

  it('blocks Write into a nested sensitive directory that does not exist yet', () => {
    const reason = detectSensitiveFileAccess('Write', { file_path: '.aws/credentials' }, tmpDir);
    expect(reason).toContain('.aws');
  });

  it('follows a symlink to its real target so a rename cannot alias a secret', () => {
    fs.writeFileSync(path.join(tmpDir, '.env'), 'SECRET=1\n');
    fs.symlinkSync(path.join(tmpDir, '.env'), path.join(tmpDir, 'notes.txt'));

    const reason = detectSensitiveFileAccess('Edit', { file_path: 'notes.txt' }, tmpDir);
    expect(reason).toContain('.env*');
  });

  it('scans Bash command tokens for sensitive paths, including --flag=path form', () => {
    expect(detectSensitiveFileAccess('Bash', { command: 'cat /home/node/.ssh/id_rsa' }, tmpDir)).toContain('.ssh');
    expect(detectSensitiveFileAccess('Bash', { command: 'docker run --env-file=.env app' }, tmpDir)).toContain('.env*');
  });

  it('follows a symlink to its real target for Bash commands too, not just Read/Write/Edit', () => {
    fs.writeFileSync(path.join(tmpDir, '.env'), 'SECRET=1\n');
    fs.symlinkSync(path.join(tmpDir, '.env'), path.join(tmpDir, 'notes.txt'));

    const reason = detectSensitiveFileAccess('Bash', { command: 'cat notes.txt' }, tmpDir);
    expect(reason).toContain('.env*');
  });

  it('allows an ordinary Bash command', () => {
    expect(detectSensitiveFileAccess('Bash', { command: 'ls -la /workspace/agent' }, tmpDir)).toBeNull();
  });

  it('is a no-op for tools it does not cover', () => {
    expect(detectSensitiveFileAccess('Grep', { pattern: '.env' }, tmpDir)).toBeNull();
  });
});

describe('claudeToolGuard', () => {
  let tmpDir: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-claude-guard-')));
    const home = path.join(tmpDir, 'home');
    fs.mkdirSync(path.join(home, '.local', 'share', 'agently-cli'), { recursive: true });
    fs.writeFileSync(path.join(home, '.local', 'share', 'agently-cli', 'config.json'), 'placeholder');
    fs.writeFileSync(path.join(tmpDir, '.env'), 'placeholder');
    fs.symlinkSync(path.join(tmpDir, '.env'), path.join(home, 'notes.txt'));
    env = { HOME: home };
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('expands the home shorthand the way the Codex hook does', () => {
    expect(claudeToolGuard('Bash', { command: 'cat ~/notes.txt' }, tmpDir, env)?.kind).toBe('sensitive');
    expect(claudeToolGuard('Read', { file_path: '$HOME/notes.txt' }, tmpDir, env)?.kind).toBe('sensitive');
  });

  it('refuses the Agently mail state files in any letter case', () => {
    expect(claudeToolGuard('Read', { file_path: '~/.local/share/agently-cli/Config.JSON' }, tmpDir, env)?.kind).toBe(
      'sensitive',
    );
  });

  it('leaves ordinary commands and files alone', () => {
    expect(claudeToolGuard('Bash', { command: 'agently-cli message +list --limit 10' }, tmpDir, env)).toBeNull();
    expect(claudeToolGuard('Bash', { command: 'ls ~ && cat ~/todo.md' }, tmpDir, env)).toBeNull();
    expect(claudeToolGuard('Read', { file_path: 'config.json' }, tmpDir, env)).toBeNull();
  });
});

describe('classifyDestructiveBashCommand', () => {
  const cwd = '/workspace/agent';

  it('blocks rm -rf targeting a mount root exactly', () => {
    expect(classifyDestructiveBashCommand('rm -rf /workspace/agent', cwd)).not.toBeNull();
  });

  it('blocks a wildcard wipe of a mount root', () => {
    expect(classifyDestructiveBashCommand('rm -rf /workspace/agent/*', cwd)).not.toBeNull();
  });

  it('blocks rm -rf ~ (resolves to the container HOME)', () => {
    expect(classifyDestructiveBashCommand('rm -rf ~', cwd)).not.toBeNull();
  });

  it('blocks $HOME-relative deletion of a protected subdirectory', () => {
    expect(classifyDestructiveBashCommand('rm -rf $HOME/.claude', cwd)).not.toBeNull();
  });

  it('blocks bare "rm -rf ." when cwd is itself a protected root', () => {
    expect(classifyDestructiveBashCommand('rm -rf .', cwd)).not.toBeNull();
  });

  it('blocks rm -rf /', () => {
    expect(classifyDestructiveBashCommand('rm -rf /', cwd)).not.toBeNull();
  });

  it('requires only the recursive flag, not -f, to trigger', () => {
    expect(classifyDestructiveBashCommand('rm -r /workspace/agent', cwd)).not.toBeNull();
  });

  it('is caught even when wrapped in sudo or bash -c', () => {
    expect(classifyDestructiveBashCommand('sudo rm -rf /workspace', cwd)).not.toBeNull();
    expect(classifyDestructiveBashCommand('bash -c "rm -rf /workspace"', cwd)).not.toBeNull();
  });

  it('allows recursive delete of an ordinary descendant directory', () => {
    expect(classifyDestructiveBashCommand('rm -rf ./node_modules', cwd)).toBeNull();
    expect(classifyDestructiveBashCommand('rm -rf /workspace/agent/scratch', cwd)).toBeNull();
  });

  it('allows a non-recursive force-delete of a single file', () => {
    expect(classifyDestructiveBashCommand('rm -f /workspace/agent/notes.txt', cwd)).toBeNull();
  });

  it('ignores rm invocations that are not recursive', () => {
    expect(classifyDestructiveBashCommand('rm /workspace/agent/notes.txt', cwd)).toBeNull();
  });

  describe('wildcard forms that a real shell would expand onto a protected root', () => {
    it('blocks a prefix-glob wipe (`/workspace/age*` expands to /workspace/agent)', () => {
      expect(classifyDestructiveBashCommand('rm -rf /workspace/age*', cwd)).not.toBeNull();
    });

    it('blocks a single-char-wildcard wipe (`/workspace/agen?` expands to /workspace/agent)', () => {
      expect(classifyDestructiveBashCommand('rm -rf /workspace/agen?', cwd)).not.toBeNull();
    });

    it('blocks a globstar wipe (`/workspace/**` reaches every protected path under /workspace)', () => {
      expect(classifyDestructiveBashCommand('rm -rf /workspace/**', cwd)).not.toBeNull();
    });

    it('still allows an ordinary wildcard delete that matches nothing protected', () => {
      expect(classifyDestructiveBashCommand('rm -rf /workspace/agent/scratch-*', cwd)).toBeNull();
    });
  });

  describe('wildcard tokens combined with a literal ".." traversal', () => {
    it('blocks an absolute wildcard+".." token that traverses onto a protected root', () => {
      const result = classifyDestructiveBashCommand('rm -rf /workspace/agent/../../home/nod*', cwd);
      expect(result).not.toBeNull();
      expect(result).toContain('/home/node');
    });

    it('blocks the equivalent relative wildcard+".." token', () => {
      expect(classifyDestructiveBashCommand('rm -rf ../../home/nod*', cwd)).not.toBeNull();
    });
  });
});

describe('classifyDestructiveBashCommand — additionalMounts discovered at /workspace/extra', () => {
  const cwd = '/workspace/agent';
  let readdirSpy: ReturnType<typeof spyOn>;
  let statSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    const originalReaddirSync = fs.readdirSync.bind(fs);
    const originalStatSync = fs.statSync.bind(fs);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    readdirSpy = spyOn(fs, 'readdirSync').mockImplementation(((p: any, opts?: any) => {
      if (p === '/workspace/extra') return ['projects'] as unknown as fs.Dirent[];
      return originalReaddirSync(p, opts);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    statSpy = spyOn(fs, 'statSync').mockImplementation(((p: any, opts?: any) => {
      if (p === '/workspace/extra/projects') {
        return { isDirectory: () => true } as fs.Stats;
      }
      return originalStatSync(p, opts);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any);
  });

  afterEach(() => {
    readdirSpy.mockRestore();
    statSpy.mockRestore();
  });

  it('blocks rm -rf targeting a mounted additionalMounts directory (finding repro)', () => {
    expect(classifyDestructiveBashCommand('rm -rf /workspace/extra/projects', cwd)).not.toBeNull();
  });

  it('still allows ordinary cleanup inside a mounted additionalMounts directory', () => {
    expect(classifyDestructiveBashCommand('rm -rf /workspace/extra/projects/build-output', cwd)).toBeNull();
  });

  it('does not false-positive on an unrelated /workspace/extra sibling name', () => {
    expect(classifyDestructiveBashCommand('rm -rf /workspace/extra/not-a-real-mount', cwd)).toBeNull();
  });

  it('blocks a wildcard+".." token that traverses onto a mounted additionalMounts directory', () => {
    const result = classifyDestructiveBashCommand('rm -rf /workspace/agent/../extra/proj*', cwd);
    expect(result).not.toBeNull();
    expect(result).toContain('/workspace/extra/projects');
  });
});
