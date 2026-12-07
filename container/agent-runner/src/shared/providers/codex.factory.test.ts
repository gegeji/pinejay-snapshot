import fs from 'fs';
import os from 'os';
import path from 'path';

import { describe, it, expect } from 'bun:test';

import { createProvider } from './factory.js';
import {
  buildCodexThreadParams,
  reviewCodexProcessEnv,
  CodexProvider,
  resolveClaudeImports,
  resolveCodexTurnTimeoutMs,
  materializeCodexGeneratedImage,
  runOneTurnForTest,
  withMemoryNoteCommit,
} from './codex.js';
import { memoryNoteForThread } from './agent-instructions.js';
import { markCodexAppServerFatal, type AppServer, type JsonRpcNotification } from './codex-app-server.js';

function fakeAppServer(): AppServer {
  const server = {
    process: {
      stdin: {
        write: (line: string) => {
          const req = JSON.parse(line) as { id: number };
          queueMicrotask(() => {
            const pending = server.pending.get(req.id);
            if (pending) {
              server.pending.delete(req.id);
              pending.resolve({ id: req.id, result: {} });
            }
          });
          return true;
        },
      },
      kill: () => true,
    },
    stdoutLines: {
      close: () => undefined,
    },
    pending: new Map(),
    notificationHandlers: [],
    serverRequestHandlers: [],
    stderrHandlers: [],
    fatalHandlers: [],
  } as unknown as AppServer;
  return server;
}

function notify(server: AppServer, notification: JsonRpcNotification): void {
  for (const handler of [...server.notificationHandlers]) handler(notification);
}

function emitStderr(server: AppServer, line: string): void {
  for (const handler of [...server.stderrHandlers]) handler(line);
}

async function drain(events: AsyncGenerator<{ type: string }>): Promise<{ type: string }[]> {
  const out: { type: string }[] = [];
  for await (const ev of events) out.push(ev);
  return out;
}

describe('createProvider (codex)', () => {
  it('returns CodexProvider for codex', () => {
    expect(createProvider('codex')).toBeInstanceOf(CodexProvider);
  });

  it('rejects a turn when no explicit Runtime Route model was supplied', () => {
    expect(() => new CodexProvider().query({ prompt: 'x', cwd: '/tmp' })).toThrow(/explicit Runtime Route model/);
  });

  it('flags stale thread errors as session-invalid', () => {
    const p = new CodexProvider();
    expect(p.isSessionInvalid(new Error('thread not found'))).toBe(true);
    expect(p.isSessionInvalid(new Error('unknown thread 123'))).toBe(true);
    expect(p.isSessionInvalid(new Error('No such thread: abc'))).toBe(true);
  });

  it('does not flag unrelated errors as session-invalid', () => {
    const p = new CodexProvider();
    expect(p.isSessionInvalid(new Error('rate limit exceeded'))).toBe(false);
    expect(p.isSessionInvalid(new Error('connection reset'))).toBe(false);
    expect(p.isSessionInvalid(new Error('codex app-server exited: code=1'))).toBe(false);
  });

  it('declares no native slash command support', () => {
    const p = new CodexProvider();
    expect(p.supportsNativeSlashCommands).toBe(false);
  });
});

describe('Codex review execution profile', () => {
  it('pins the initialized PATH for disabled-browser native shells, including resumed threads', () => {
    const params = buildCodexThreadParams({
      model: 'gpt-5',
      cwd: '/workspace/agent',
      env: { NANOCLAW_UNAVAILABLE_CAPABILITIES: 'browser', PATH: '/tmp/refusal:/usr/bin' },
    });
    expect(params.config).toEqual({
      project_doc_max_bytes: 0,
      shell_environment_policy: { set: { PATH: '/tmp/refusal:/usr/bin' } },
    });
    expect(
      buildCodexThreadParams({ model: 'gpt-5', cwd: '/workspace/agent', env: { PATH: '/usr/bin' } }).config,
    ).toEqual({ project_doc_max_bytes: 0 });
  });

  it('uses the read-only sandbox for proposal-only review turns', () => {
    const params = buildCodexThreadParams({
      model: 'gpt-5',
      cwd: '/workspace/agent',
      instructions: 'review only',
      executionProfile: 'review',
    });
    expect(params.sandbox).toBe('read-only');
    expect(params.approvalPolicy).toBe('never');
    expect(params.ephemeral).toBe(true);
    expect(params.config).toEqual({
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
    });
  });

  it('starts the review app-server with only its credential-proxy route, without MCP secrets', () => {
    expect(
      reviewCodexProcessEnv({
        HOME: '/home/node',
        PATH: '/usr/bin',
        OPENAI_BASE_URL: 'http://gateway.test:3001/codex-main/v1',
        OPENAI_API_KEY: 'container-bearer',
        NMEM_API_KEY: 'secret',
        NANOCLAW_BROWSER_GATEWAY_BEARER: 'secret',
      }),
    ).toEqual({
      HOME: '/home/node',
      PATH: '/usr/bin',
      OPENAI_BASE_URL: 'http://gateway.test:3001/codex-main/v1',
      OPENAI_API_KEY: 'container-bearer',
    });
  });

  it('keeps the egress proxy route for the review app-server', () => {
    expect(
      reviewCodexProcessEnv({
        HOME: '/home/node',
        HTTPS_PROXY: 'http://host.docker.internal:7890',
        NO_PROXY: 'host.docker.internal,localhost',
        NMEM_API_KEY: 'secret',
      }),
    ).toEqual({
      HOME: '/home/node',
      HTTPS_PROXY: 'http://host.docker.internal:7890',
      NO_PROXY: 'host.docker.internal,localhost',
    });
  });
});

describe('resolveClaudeImports', () => {
  function scratchDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'codex-imports-'));
  }

  it('inlines a single relative import', () => {
    const dir = scratchDir();
    fs.writeFileSync(path.join(dir, 'fragment.md'), 'FRAGMENT CONTENT');
    const resolved = resolveClaudeImports('before\n@./fragment.md\nafter', dir);
    expect(resolved).toContain('FRAGMENT CONTENT');
    expect(resolved).not.toContain('@./fragment.md');
    expect(resolved).toMatch(/before[\s\S]*FRAGMENT CONTENT[\s\S]*after/);
  });

  it('expands the composed instruction and memory imports once each', () => {
    const dir = scratchDir();
    fs.mkdirSync(path.join(dir, '.agent-instructions'));
    fs.writeFileSync(path.join(dir, '.agent-instructions', 'CLAUDE.local.md'), 'PERSONA RULES');
    fs.writeFileSync(path.join(dir, '.agent-instructions', 'CLAUDE.static.md'), 'STATIC RULES');
    fs.writeFileSync(path.join(dir, 'AGENT_MEMORY.md'), 'REMEMBERED FACT');
    const composed = [
      '<!-- Composed at spawn -->',
      '@./.agent-instructions/CLAUDE.static.md',
      '@./.agent-instructions/CLAUDE.local.md',
      '@./AGENT_MEMORY.md',
    ].join('\n');

    const resolved = resolveClaudeImports(composed, dir);

    for (const text of ['PERSONA RULES', 'STATIC RULES', 'REMEMBERED FACT']) {
      expect(resolved.split(text)).toHaveLength(2);
    }
  });

  it('expands nested imports relative to the parent file', () => {
    const dir = scratchDir();
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'inner.md'), 'INNER');
    fs.writeFileSync(path.join(dir, 'sub', 'outer.md'), '@./inner.md');
    const resolved = resolveClaudeImports('@./sub/outer.md', dir);
    expect(resolved).toBe('INNER');
  });

  it('drops relative imports that escape the initial import root', () => {
    const parent = scratchDir();
    const root = path.join(parent, 'root');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(parent, 'outside.md'), 'OUTSIDE SECRET');
    const resolved = resolveClaudeImports('@../outside.md', root);
    expect(resolved).not.toContain('OUTSIDE SECRET');
    expect(resolved).toBe('');
  });

  it('drops absolute imports even when the target exists', () => {
    const dir = scratchDir();
    const outside = path.join(scratchDir(), 'absolute-secret.md');
    fs.writeFileSync(outside, 'ABSOLUTE SECRET');
    const resolved = resolveClaudeImports(`@${outside}`, dir);
    expect(resolved).not.toContain('ABSOLUTE SECRET');
    expect(resolved).toBe('');
  });

  it('drops symlink imports whose real path escapes the initial import root', () => {
    const parent = scratchDir();
    const root = path.join(parent, 'root');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(parent, 'outside.md'), 'SYMLINK SECRET');
    fs.symlinkSync(path.join(parent, 'outside.md'), path.join(root, 'link.md'));
    const resolved = resolveClaudeImports('@./link.md', root);
    expect(resolved).not.toContain('SYMLINK SECRET');
    expect(resolved).toBe('');
  });

  it('drops missing imports to empty text rather than leaving raw @path', () => {
    const dir = scratchDir();
    const resolved = resolveClaudeImports('before\n@./does-not-exist.md\nafter', dir);
    expect(resolved).not.toContain('@./does-not-exist.md');
    expect(resolved).toContain('before');
    expect(resolved).toContain('after');
  });

  it('breaks cycles', () => {
    const dir = scratchDir();
    fs.writeFileSync(path.join(dir, 'a.md'), '@./b.md');
    fs.writeFileSync(path.join(dir, 'b.md'), '@./a.md');
    const resolved = resolveClaudeImports('@./a.md', dir);
    expect(typeof resolved).toBe('string');
  });

  it('leaves non-import @ mentions alone (only line-anchored @<path> is imported)', () => {
    const dir = scratchDir();
    const resolved = resolveClaudeImports('email @someone for details', dir);
    expect(resolved).toBe('email @someone for details');
  });
});

describe('Codex thread params', () => {
  it('passes NanoClaw instructions as developerInstructions, not only baseInstructions', () => {
    const params = buildCodexThreadParams({
      model: 'gpt-test',
      cwd: '/workspace/agent',
      instructions: 'You are feed_intel. Call read_feed_pending.',
    });

    expect(params.developerInstructions).toContain('You are feed_intel');
    expect(params.baseInstructions).toBeUndefined();
  });
});

describe('resolveCodexTurnTimeoutMs', () => {
  it('keeps the fleet default when unset or invalid', () => {
    expect(resolveCodexTurnTimeoutMs(undefined)).toBe(480_000);
    expect(resolveCodexTurnTimeoutMs(Number.NaN)).toBe(480_000);
    expect(resolveCodexTurnTimeoutMs(30_000)).toBe(480_000);
  });

  it('accepts a bounded per-group override', () => {
    expect(resolveCodexTurnTimeoutMs(480_000)).toBe(480_000);
  });

  it('clamps extreme overrides below the host absolute ceiling', () => {
    expect(resolveCodexTurnTimeoutMs(30 * 60 * 1000)).toBe(15 * 60 * 1000);
  });
});

describe('runOneTurnForTest', () => {
  it('reports the turn and its MCP tool calls as neutral events before the result', async () => {
    const server = fakeAppServer();
    const seen: string[] = [];
    let initYielded = false;
    const events = runOneTurnForTest(
      server,
      'thread-1',
      'score items',
      'gpt-test',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
      {
        turnId: 'turn-9',
        neutralEvents: {
          emit: async (event) => {
            seen.push(
              event.type === 'tool_execution_start' || event.type === 'tool_execution_end'
                ? `${event.type}:${event.toolName}:${event.turnId}`
                : `${event.type}:${event.turnId}`,
            );
          },
        },
      },
    );
    await events.next();
    const item = { id: 'mcp-1', type: 'mcpToolCall', server: 'nanoclaw', tool: 'write_feed_score' };
    await new Promise((resolve) => setTimeout(resolve, 0));
    notify(server, { method: 'item/started', params: { item } });
    notify(server, { method: 'item/completed', params: { item: { ...item, status: 'completed' } } });
    notify(server, { method: 'turn/completed', params: {} });
    const out = await drain(events);
    expect(out.at(-1)?.type).toBe('result');
    expect(seen).toEqual([
      'turn_start:turn-9',
      'tool_execution_start:mcp__nanoclaw__write_feed_score:turn-9',
      'tool_execution_end:mcp__nanoclaw__write_feed_score:turn-9',
      'turn_end:turn-9',
    ]);
  });

  it('surfaces a completed native image generation item as a generated-image event', async () => {
    const server = fakeAppServer();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-native-image-'));
    const previousCodexHome = process.env.CODEX_HOME;
    const codexHome = path.join(tempRoot, 'codex-home');
    const imageDir = path.join(codexHome, 'generated_images', 'thread-1');
    const imagePath = path.join(imageDir, 'image-call-1.png');
    fs.mkdirSync(imageDir, { recursive: true });
    fs.writeFileSync(
      imagePath,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
        'base64',
      ),
    );
    process.env.CODEX_HOME = codexHome;

    try {
      let initYielded = false;
      const events = runOneTurnForTest(
        server,
        'thread-1',
        'generate an image',
        'gpt-5.6-sol',
        tempRoot,
        () => initYielded,
        () => {
          initYielded = true;
        },
      );

      await expect(events.next()).resolves.toEqual({
        done: false,
        value: { type: 'init', continuation: 'thread-1' },
      });

      const completedImageNotification: JsonRpcNotification = {
        method: 'item/completed',
        params: {
          item: {
            id: 'image-call-1',
            type: 'imageGeneration',
            status: 'completed',
            result: 'unused-when-saved-path-exists',
            savedPath: imagePath,
          },
        },
      };
      notify(server, completedImageNotification);
      notify(server, completedImageNotification);
      notify(server, { method: 'turn/completed', params: {} });

      const out = (await drain(events)) as Array<{ type: string; path?: string; filename?: string }>;
      expect(out.filter((event) => event.type === 'generated-image')).toEqual([
        {
          type: 'generated-image',
          path: fs.realpathSync(imagePath),
          filename: 'image-call-1.png',
        },
      ]);
    } finally {
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('materializes bounded PNG bytes when savedPath is missing or outside CODEX_HOME', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-native-image-fallback-'));
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
      'base64',
    );
    try {
      const event = materializeCodexGeneratedImage(
        {
          id: 'image/fallback',
          type: 'imageGeneration',
          status: 'completed',
          savedPath: '/etc/passwd',
          result: png.toString('base64'),
        },
        tempRoot,
      );

      expect(event).toMatchObject({
        type: 'generated-image',
        filename: 'codex-generated-image_fallback.png',
      });
      if ('error' in event) throw new Error(event.error);
      expect(event.path.startsWith(path.join(tempRoot, 'generated-images') + path.sep)).toBe(true);
      expect(fs.readFileSync(event.path)).toEqual(png);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('rejects a completed native image with neither a trusted path nor valid PNG bytes', () => {
    const result = materializeCodexGeneratedImage(
      {
        id: 'image-invalid',
        type: 'imageGeneration',
        status: 'completed',
        savedPath: '/etc/passwd',
        result: Buffer.from('not a png').toString('base64'),
      },
      os.tmpdir(),
    );
    expect(result).toEqual({ error: 'generated image result is not a PNG' });
  });

  it('sends the query outputSchema on turn/start', async () => {
    const server = fakeAppServer();
    const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
    const stdin = server.process.stdin;
    if (!stdin) throw new Error('fake app server has no stdin');
    const write = stdin.write.bind(stdin);
    stdin.write = ((line: string) => {
      sent.push(JSON.parse(line) as { method: string; params: Record<string, unknown> });
      return write(line);
    }) as typeof stdin.write;
    const schema = { type: 'object', additionalProperties: false, required: [], properties: {} };
    let initYielded = false;
    const events = runOneTurnForTest(
      server,
      'thread-1',
      'review',
      'gpt-test',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
      { outputSchema: schema },
    );

    await events.next();
    notify(server, { method: 'turn/completed', params: {} });
    await drain(events);

    const turnStart = sent.find((request) => request.method === 'turn/start');
    expect(turnStart?.params.outputSchema).toEqual(schema);
  });

  it('captures the complete app-server tokenUsage envelope on the result event', async () => {
    const server = fakeAppServer();
    let initYielded = false;
    const events = runOneTurnForTest(
      server,
      'thread-1',
      'hello',
      'gpt-5.6-terra',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
    );

    await expect(events.next()).resolves.toEqual({
      done: false,
      value: { type: 'init', continuation: 'thread-1' },
    });

    const tokenUsage = {
      last: {
        totalTokens: 1115,
        inputTokens: 1000,
        cachedInputTokens: 200,
        outputTokens: 100,
        reasoningOutputTokens: 15,
        futureTokenMetric: 7,
      },
      total: {
        totalTokens: 7115,
        inputTokens: 6000,
        cachedInputTokens: 3200,
        outputTokens: 700,
        reasoningOutputTokens: 415,
      },
      modelContextWindow: 1_050_000,
      futureEnvelopeField: 'preserve-me',
    };
    const usageParams = {
      threadId: 'thread-1',
      turnId: 'turn-1',
      tokenUsage,
      futureNotificationField: 'preserve-me-too',
    };
    notify(server, { method: 'thread/tokenUsage/updated', params: usageParams });
    notify(server, { method: 'turn/completed', params: {} });

    const out = await drain(events);
    const result = out.find((event) => event.type === 'result') as
      | {
          type: 'result';
          usage?: { rawUsage?: Record<string, unknown>; breakdown: Array<{ key: string; value: number }> };
        }
      | undefined;
    expect(result?.usage?.rawUsage).toEqual(usageParams);
    expect(result?.usage?.breakdown.find((field) => field.key === 'total_tokens')?.value).toBe(1115);
    expect(result?.usage?.breakdown.find((field) => field.key === 'model_context_window')?.value).toBe(1_050_000);
  });

  it('throws when Codex reports turn failure', async () => {
    const server = fakeAppServer();
    let initYielded = false;
    const events = runOneTurnForTest(
      server,
      'thread-1',
      'hello',
      'gpt-test',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
    );

    await expect(events.next()).resolves.toEqual({
      done: false,
      value: { type: 'init', continuation: 'thread-1' },
    });

    notify(server, { method: 'turn/failed', params: { error: { message: 'codex turn exploded' } } });

    await expect(events.next()).resolves.toEqual({
      done: false,
      value: { type: 'activity' },
    });
    let thrown: unknown;
    try {
      await events.next();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/codex turn exploded/);
    expect((thrown as { classification?: string }).classification).toBe('unknown');
  });

  it('surfaces a usage-limit turn/completed(failed) as a classified error event', async () => {
    const server = fakeAppServer();
    let initYielded = false;
    const events = runOneTurnForTest(
      server,
      'thread-1',
      'hello',
      'gpt-5.5',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
    );
    await expect(events.next()).resolves.toEqual({
      done: false,
      value: { type: 'init', continuation: 'thread-1' },
    });

    const usageLimitMsg =
      "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 11:00 PM.";
    notify(server, {
      method: 'turn/completed',
      params: { turn: { status: 'failed', error: { message: usageLimitMsg, codexErrorInfo: 'usageLimitExceeded' } } },
    });

    const out = (await drain(events)) as Array<{
      type: string;
      message?: string;
      classification?: string;
      model?: string;
      requestId?: string;
      text?: string | null;
      isError?: boolean;
    }>;
    const err = out.find((e) => e.type === 'error');
    expect(err?.message).toBe(usageLimitMsg);
    expect(err?.classification).toBe('quota');
    expect(err?.model).toBe('gpt-5.5');
    expect(err?.requestId).toBe('thread-1');
    const result = out.find((e) => e.type === 'result') as
      { type: string; text?: string | null; isError?: boolean } | undefined;
    expect(result).toBeDefined();
    expect(result?.text).toBe(usageLimitMsg);
    expect(result?.isError).toBe(true);
  });

  it('surfaces a non-retryable top-level `error` notification as a classified error event', async () => {
    const server = fakeAppServer();
    let initYielded = false;
    const events = runOneTurnForTest(
      server,
      'thread-1',
      'hello',
      'gpt-5.5',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
    );
    await expect(events.next()).resolves.toEqual({
      done: false,
      value: { type: 'init', continuation: 'thread-1' },
    });

    notify(server, {
      method: 'error',
      params: { error: { message: 'boom', codexErrorInfo: 'someBackendError' }, willRetry: false },
    });
    notify(server, { method: 'turn/completed', params: {} });

    const out = (await drain(events)) as Array<{
      type: string;
      message?: string;
      classification?: string;
      text?: string | null;
      isError?: boolean;
    }>;
    const errors = out.filter((e) => e.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe('boom');
    expect(errors[0].classification).toBe('unknown');
    const result = out.find((e) => e.type === 'result');
    expect(result?.text).toBe('boom');
    expect(result?.isError).toBe(true);
  });

  it('surfaces a retryable `error` notification as a non-terminal retryInFlight event (self-heal visibility)', async () => {
    const server = fakeAppServer();
    let initYielded = false;
    const events = runOneTurnForTest(
      server,
      'thread-1',
      'hello',
      'gpt-5.5',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
    );
    await expect(events.next()).resolves.toEqual({
      done: false,
      value: { type: 'init', continuation: 'thread-1' },
    });

    notify(server, {
      method: 'error',
      params: { error: { message: 'transient' }, willRetry: true },
    });
    notify(server, {
      method: 'item/completed',
      params: { item: { type: 'agentMessage', text: 'recovered answer' } },
    });
    notify(server, { method: 'turn/completed', params: {} });

    const out = (await drain(events)) as Array<{
      type: string;
      message?: string;
      classification?: string;
      retryInFlight?: boolean;
      model?: string;
      requestId?: string;
      text?: string | null;
      isError?: boolean;
    }>;
    const errors = out.filter((e) => e.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe('transient');
    expect(errors[0].retryInFlight).toBe(true);
    expect(errors[0].classification).toBe('network');
    expect(errors[0].model).toBe('gpt-5.5');
    expect(errors[0].requestId).toBe('thread-1');
    const result = out.find((e) => e.type === 'result');
    expect(result?.text).toBe('recovered answer');
    expect(result?.isError).toBeFalsy();
  });

  it('keeps a recognized class on a retryable `error` notification', async () => {
    const server = fakeAppServer();
    let initYielded = false;
    const events = runOneTurnForTest(
      server,
      'thread-1',
      'hello',
      'gpt-5.5',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
    );
    await events.next();

    notify(server, {
      method: 'error',
      params: { error: { message: 'Rate limit reached, retrying' }, willRetry: true },
    });
    notify(server, { method: 'turn/completed', params: {} });

    const out = (await drain(events)) as Array<{ type: string; classification?: string; retryInFlight?: boolean }>;
    const [retry] = out.filter((e) => e.type === 'error');
    expect(retry).toMatchObject({ classification: 'rate-limit', retryInFlight: true });
  });

  it('throws immediately when the Codex app-server becomes fatal during an active turn', async () => {
    const server = fakeAppServer();
    let initYielded = false;
    const events = runOneTurnForTest(
      server,
      'thread-1',
      'hello',
      'gpt-test',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
    );

    await expect(events.next()).resolves.toEqual({
      done: false,
      value: { type: 'init', continuation: 'thread-1' },
    });

    markCodexAppServerFatal(server, new Error('app-server exited during turn'));

    await expect(events.next()).rejects.toThrow(/app-server exited during turn/);
  });

  it('throws when an active Codex turn times out', async () => {
    const server = fakeAppServer();
    let initYielded = false;
    const events = runOneTurnForTest(
      server,
      'thread-1',
      'hello',
      'gpt-test',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
      { timeoutMs: 5 },
    );

    await expect(events.next()).resolves.toEqual({
      done: false,
      value: { type: 'init', continuation: 'thread-1' },
    });

    let thrown: unknown;
    try {
      await events.next();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/没有新的模型\/工具活动|重试/);
    expect((thrown as { classification?: string }).classification).toBe('network');
  });

  it('refreshes the inactivity timeout on Codex notifications', async () => {
    const server = fakeAppServer();
    let initYielded = false;
    const events = runOneTurnForTest(
      server,
      'thread-1',
      'hello',
      'gpt-test',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
      { timeoutMs: 80 },
    );

    await expect(events.next()).resolves.toEqual({
      done: false,
      value: { type: 'init', continuation: 'thread-1' },
    });

    const rest = drain(events);
    setTimeout(() => notify(server, { method: 'item/agentMessage/delta', params: { delta: 'still working' } }), 45);
    setTimeout(() => notify(server, { method: 'turn/completed', params: {} }), 95);

    const out = await rest;
    expect(out.some((e) => e.type === 'activity')).toBe(true);
    expect(out.some((e) => e.type === 'result')).toBe(true);
  });

  it('fast-fails after a connect-fatal stderr streak with no intervening activity', async () => {
    const server = fakeAppServer();
    let initYielded = false;
    const events = runOneTurnForTest(
      server,
      'thread-1',
      'hello',
      'gpt-test',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
      { timeoutMs: 60_000, connectFatalStreak: 2, connectFatalQuietMs: 0 },
    );

    await expect(events.next()).resolves.toEqual({
      done: false,
      value: { type: 'init', continuation: 'thread-1' },
    });

    emitStderr(server, 'ERROR codex_api::endpoint::responses_websocket: failed to connect to websocket');
    emitStderr(server, 'failed to lookup address information: Try again, url: wss://chatgpt.com/...');

    await expect(events.next()).rejects.toThrow(/模型后端连接|连接暂时中断/);
  });

  it('does NOT fast-fail when activity interleaves the connect-fatal lines', async () => {
    const server = fakeAppServer();
    let initYielded = false;
    const events = runOneTurnForTest(
      server,
      'thread-1',
      'hello',
      'gpt-test',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
      { timeoutMs: 60_000, connectFatalStreak: 2, connectFatalQuietMs: 0 },
    );

    await expect(events.next()).resolves.toEqual({
      done: false,
      value: { type: 'init', continuation: 'thread-1' },
    });

    emitStderr(server, 'ERROR codex_api::endpoint::responses_websocket: failed to connect to websocket');
    notify(server, { method: 'item/agentMessage/delta', params: { delta: 'hi' } });
    emitStderr(server, 'ERROR codex_api::endpoint::responses_websocket: failed to connect to websocket');
    notify(server, { method: 'turn/completed', params: {} });

    const rest = await drain(events);
    expect(rest.some((e) => e.type === 'result')).toBe(true);
  });

  it('a single transient connect-fatal line does not kill the turn (default streak)', async () => {
    const server = fakeAppServer();
    let initYielded = false;
    const events = runOneTurnForTest(
      server,
      'thread-1',
      'hello',
      'gpt-test',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
      { timeoutMs: 60_000, connectFatalQuietMs: 0 },
    );

    await expect(events.next()).resolves.toEqual({
      done: false,
      value: { type: 'init', continuation: 'thread-1' },
    });

    emitStderr(server, 'ERROR codex_api::endpoint::responses_websocket: failed to connect to websocket');
    notify(server, { method: 'turn/completed', params: {} });

    const rest = await drain(events);
    expect(rest.some((e) => e.type === 'result')).toBe(true);
  });

  it('ignores non-backend MCP/app-catalog stderr (must not false-fire on a busy turn)', async () => {
    const server = fakeAppServer();
    let initYielded = false;
    const events = runOneTurnForTest(
      server,
      'thread-1',
      'hello',
      'gpt-test',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
      { timeoutMs: 60_000, connectFatalStreak: 2, connectFatalQuietMs: 0 },
    );

    await expect(events.next()).resolves.toEqual({
      done: false,
      value: { type: 'init', continuation: 'thread-1' },
    });

    emitStderr(server, 'worker quit with fatal: error sending request for url (http://192.0.2.11:14242/mcp/)');
    emitStderr(
      server,
      'http/request failed: error sending request for url (https://chatgpt.com/backend-api/wham/apps)',
    );
    emitStderr(server, 'worker quit with fatal: error sending request for url (http://192.0.2.11:14242/mcp/)');
    notify(server, { method: 'turn/completed', params: {} });

    const rest = await drain(events);
    expect(rest.some((e) => e.type === 'result')).toBe(true);
  });

  it('ignores the benign startup model-refresh stderr line', async () => {
    const server = fakeAppServer();
    let initYielded = false;
    const events = runOneTurnForTest(
      server,
      'thread-1',
      'hello',
      'gpt-test',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
      { timeoutMs: 60_000, connectFatalStreak: 2, connectFatalQuietMs: 0 },
    );

    await expect(events.next()).resolves.toEqual({
      done: false,
      value: { type: 'init', continuation: 'thread-1' },
    });

    emitStderr(server, 'ERROR codex_models_manager: failed to refresh available models: Token data is not available');
    emitStderr(server, 'ERROR codex_models_manager: failed to refresh available models: Token data is not available');
    notify(server, { method: 'turn/completed', params: {} });

    const rest = await drain(events);
    expect(rest.some((e) => e.type === 'result')).toBe(true);
  });
});

describe('runOneTurnForTest — agent message phases', () => {
  type Notice = { method: string; params: Record<string, unknown> };
  type ResultEvent = { type: string; text?: string | null; isError?: boolean };

  const message = (id: string, phase: string | null, text: string) => ({ id, type: 'agentMessage', phase, text });
  const started = (item: Record<string, unknown>): Notice => ({ method: 'item/started', params: { item } });
  const completed = (item: Record<string, unknown>): Notice => ({ method: 'item/completed', params: { item } });
  const delta = (itemId: string, text: string): Notice => ({
    method: 'item/agentMessage/delta',
    params: { itemId, delta: text },
  });
  const toolCall = { id: 'tool-1', type: 'mcpToolCall', server: 'nanoclaw', tool: 'send_file' };

  async function resultOf(notices: Notice[]): Promise<ResultEvent> {
    const server = fakeAppServer();
    let initYielded = false;
    const events = runOneTurnForTest(
      server,
      'thread-1',
      'hello',
      'gpt-test',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
    );
    await events.next();
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const n of notices) notify(server, n);
    notify(server, { method: 'turn/completed', params: {} });
    const out = (await drain(events)) as ResultEvent[];
    return out.find((e) => e.type === 'result')!;
  }

  it('drops streamed commentary when the final answer is empty', async () => {
    const result = await resultOf([
      started(message('m1', 'commentary', '')),
      delta('m1', 'I will prepare '),
      delta('m1', 'the sample file.'),
      completed(message('m1', 'commentary', 'I will prepare the sample file.')),
      started(message('m2', 'final_answer', '')),
      completed(message('m2', 'final_answer', '')),
    ]);
    expect(result.text).toBeNull();
    expect(result.isError).toBe(false);
  });

  it('keeps a non-empty final answer and ignores the commentary before it', async () => {
    const result = await resultOf([
      started(message('m1', 'commentary', '')),
      delta('m1', 'Checking the sample data.'),
      completed(message('m1', 'commentary', 'Checking the sample data.')),
      started(message('m2', 'final_answer', '')),
      delta('m2', 'The sample '),
      delta('m2', 'is ready.'),
      completed(message('m2', 'final_answer', 'The sample is ready.')),
    ]);
    expect(result.text).toBe('The sample is ready.');
  });

  it('produces no result text after a tool call already sent the reply and the final answer is empty', async () => {
    const result = await resultOf([
      started(message('m1', 'commentary', '')),
      delta('m1', 'I will create the demo file.'),
      completed(message('m1', 'commentary', 'I will create the demo file.')),
      started(toolCall),
      completed({ ...toolCall, status: 'completed' }),
      started(message('m2', 'final_answer', '')),
      completed(message('m2', 'final_answer', '')),
    ]);
    expect(result.text).toBeNull();
  });

  it('produces no result text for a turn with only commentary, leaving the empty-turn notice to the poll loop', async () => {
    const result = await resultOf([
      started(message('m1', 'commentary', '')),
      delta('m1', 'Looking into the demo request.'),
      completed(message('m1', 'commentary', 'Looking into the demo request.')),
    ]);
    expect(result.text).toBeNull();
    expect(result.isError).toBe(false);
  });

  it('treats commentary announced only on item/started as commentary for its deltas', async () => {
    const result = await resultOf([started(message('m1', 'commentary', '')), delta('m1', 'Working on it.')]);
    expect(result.text).toBeNull();
  });

  it('keeps legacy messages without a phase as the reply', async () => {
    const result = await resultOf([
      delta('m1', 'plain '),
      delta('m1', 'reply'),
      completed({ id: 'm1', type: 'agentMessage', text: 'plain reply' }),
    ]);
    expect(result.text).toBe('plain reply');
  });

  it('keeps streamed reply text when the turn ends before the final item completes', async () => {
    const result = await resultOf([started(message('m2', 'final_answer', '')), delta('m2', 'partial reply')]);
    expect(result.text).toBe('partial reply');
  });
});

describe('runOneTurnForTest — external abort', () => {
  it('unwinds an in-flight turn when the query is aborted', async () => {
    const server = fakeAppServer();
    const controller = new AbortController();
    let initYielded = false;
    const events = runOneTurnForTest(
      server,
      'thread-abort',
      'hello',
      'gpt-test',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
      { timeoutMs: 60_000, signal: controller.signal },
    );

    await expect(events.next()).resolves.toEqual({
      done: false,
      value: { type: 'init', continuation: 'thread-abort' },
    });

    controller.abort();

    const rest = await drain(events);
    expect(rest.some((e) => e.type === 'result')).toBe(false);
    expect(server.notificationHandlers).toHaveLength(0);
  });
});

describe('runOneTurnForTest — text deltas for the preview', () => {
  type Notice = { method: string; params: Record<string, unknown> };
  const message = (id: string, phase: string | null, text: string) => ({ id, type: 'agentMessage', phase, text });
  const started = (item: Record<string, unknown>): Notice => ({ method: 'item/started', params: { item } });
  const completed = (item: Record<string, unknown>): Notice => ({ method: 'item/completed', params: { item } });
  const delta = (itemId: string, text: string): Notice => ({
    method: 'item/agentMessage/delta',
    params: { itemId, delta: text },
  });

  async function eventsOf(notices: Notice[], textDeltas: boolean): Promise<Array<Record<string, unknown>>> {
    const server = fakeAppServer();
    let initYielded = false;
    const events = runOneTurnForTest(
      server,
      'thread-1',
      'hello',
      'gpt-test',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
      { textDeltas },
    );
    await events.next();
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const n of notices) notify(server, n);
    notify(server, { method: 'turn/completed', params: {} });
    return (await drain(events)) as Array<Record<string, unknown>>;
  }

  const textEvents = (events: Array<Record<string, unknown>>) => events.filter((e) => e.type === 'text-delta');

  it('forwards reply deltas and keeps commentary out of the preview text', async () => {
    const events = await eventsOf(
      [
        started(message('m1', 'commentary', '')),
        delta('m1', 'Checking the sample data.'),
        completed(message('m1', 'commentary', 'Checking the sample data.')),
        started(message('m2', 'final_answer', '')),
        delta('m2', 'The sample '),
        delta('m2', 'is ready.'),
        completed(message('m2', 'final_answer', 'The sample is ready.')),
      ],
      true,
    );
    expect(textEvents(events)).toEqual([
      { type: 'text-delta', text: 'The sample ' },
      { type: 'text-delta', text: 'is ready.' },
    ]);
    expect(events.find((e) => e.type === 'result')).toMatchObject({ text: 'The sample is ready.' });
  });

  it('forwards deltas of a message without a phase and restarts at the next reply item', async () => {
    const events = await eventsOf([delta('m1', 'draft one'), delta('m2', 'second'), delta('m2', ' item')], true);
    expect(textEvents(events)).toEqual([
      { type: 'text-delta', text: 'draft one' },
      { type: 'text-delta', text: 'second', restart: true },
      { type: 'text-delta', text: ' item' },
    ]);
  });

  it('emits no text-delta unless the query asked for them', async () => {
    const events = await eventsOf([started(message('m2', 'final_answer', '')), delta('m2', 'hi')], false);
    expect(textEvents(events)).toEqual([]);
    expect(events.find((e) => e.type === 'result')).toMatchObject({ text: 'hi' });
  });
});

describe('memory note delivery record', () => {
  function setup(): { group: string; state: string; cleanup: () => void } {
    const group = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-memory-group-'));
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-memory-state-'));
    fs.writeFileSync(path.join(group, 'AGENT_MEMORY.md'), 'first\n');
    memoryNoteForThread('thread-1', false, state, group);
    fs.writeFileSync(path.join(group, 'AGENT_MEMORY.md'), 'second\n');
    return {
      group,
      state,
      cleanup: () => {
        fs.rmSync(group, { recursive: true, force: true });
        fs.rmSync(state, { recursive: true, force: true });
      },
    };
  }

  function turn(server: AppServer, signal?: AbortSignal) {
    let initYielded = false;
    return runOneTurnForTest(
      server,
      'thread-1',
      'hello',
      'gpt-test',
      '/workspace',
      () => initYielded,
      () => {
        initYielded = true;
      },
      { timeoutMs: 60_000, signal },
    );
  }

  it('records the note once the turn completes normally', async () => {
    const { group, state, cleanup } = setup();
    try {
      const note = memoryNoteForThread('thread-1', true, state, group);
      expect(note.text).toContain('second');
      const server = fakeAppServer();
      const events = withMemoryNoteCommit(turn(server), note);
      await events.next();
      await new Promise((resolve) => setTimeout(resolve, 0));
      notify(server, {
        method: 'item/completed',
        params: { item: { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: 'ok' } },
      });
      notify(server, { method: 'turn/completed', params: {} });
      await drain(events);
      expect(memoryNoteForThread('thread-1', true, state, group).text).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('does not record the note when the turn is cancelled, so the next resume sends it again', async () => {
    const { group, state, cleanup } = setup();
    try {
      const note = memoryNoteForThread('thread-1', true, state, group);
      const server = fakeAppServer();
      const controller = new AbortController();
      const events = withMemoryNoteCommit(turn(server, controller.signal), note);
      await events.next();
      controller.abort();
      await drain(events);
      expect(memoryNoteForThread('thread-1', true, state, group).text).toContain('second');
    } finally {
      cleanup();
    }
  });

  it('does not record the note when Codex reports the turn failed, even with streamed text', async () => {
    const { group, state, cleanup } = setup();
    try {
      const note = memoryNoteForThread('thread-1', true, state, group);
      const server = fakeAppServer();
      const events = withMemoryNoteCommit(turn(server), note);
      await events.next();
      await new Promise((resolve) => setTimeout(resolve, 0));
      notify(server, { method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: 'partial' } });
      notify(server, {
        method: 'turn/completed',
        params: { turn: { status: 'failed', error: { message: 'backend failed' } } },
      });
      await drain(events);
      expect(memoryNoteForThread('thread-1', true, state, group).text).toContain('second');
    } finally {
      cleanup();
    }
  });
});
